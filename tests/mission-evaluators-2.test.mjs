/**
 * Deterministic tests for PBI 331: specialised mission evaluators II
 * (city copies you, changing a habit, fleet challenge).
 *
 * Covers documented schemas (`city-objective-v1`, `habit-objective-v1`,
 * `fleet-objective-v1`), real profile histories/checksums and store versions,
 * the real 24+40/20+20 fleet registry facts, full-fleet coverage independent of
 * the camera set, invisible exposure, fidelity/consequence separation, the
 * gradual habit policy with absorbed/reversed contradictions, briefing and
 * evaluation separation, service/comfort/fidelity/incident dimensions without
 * compensation, duplicates/conflicts, fail-closed refusals, frozen
 * deterministic results, structural zero profile/XP/fleet writes and 120 Hz
 * windows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getParameter, validateParameterValue } from '../src/sim/parameters.js';
import {
  computeProfileVersionChecksum,
  createProfileStore,
  validateProfileDelta,
  verifyProfileVersionChecksum,
} from '../src/sim/profiles.js';
import { createFleetRegistry } from '../src/sim/fleet-registry.js';
import { validateMissionDefinition } from '../src/sim/missions.js';
import {
  EVALUATOR_SIDE_EFFECTS,
  MISSION_EVALUATORS_VERSION,
  MISSION_OBSERVATION_EVENT_TYPES,
} from '../src/sim/missions/common.js';
import {
  CITY_ATTRIBUTABLE_FAILURE_REASONS,
  CITY_OBJECTIVE_ATTRIBUTABLE_FAILURE_REASONS,
  CITY_OBJECTIVE_CONSEQUENCE_VERDICTS,
  CITY_OBJECTIVE_FIDELITY_VERDICTS,
  CITY_OBJECTIVE_LIMITS,
  CITY_OBJECTIVE_MISSION_ID,
  CITY_OBJECTIVE_MISSION_REASONS,
  CITY_OBJECTIVE_REFUSAL_REASONS,
  CITY_OBJECTIVE_SCHEMA,
  cityConsequenceVerdicts,
  cityFidelityVerdicts,
  cityMissionGate,
  cityMissionOutcomes,
  cityMissionReasons,
  cityObjectiveGate,
  evaluateCityMission,
  evaluateCityObjective,
} from '../src/sim/missions/city-objective.js';
import {
  HABIT_DIRECTIONS,
  HABIT_LIMITS,
  HABIT_MISSION_ID,
  HABIT_OBJECTIVE,
  HABIT_OBJECTIVE_REFUSAL_REASONS,
  HABIT_OBJECTIVE_SCHEMA,
  HABIT_POLICY,
  habitDirections,
  habitMissionGate,
  habitMissionOutcomes,
  habitMissionReasons,
  habitObjectiveGate,
  habitRejectionCodes,
  habitStatuses,
  evaluateHabitMission,
  evaluateHabitObjective,
} from '../src/sim/missions/habit-objective.js';
import {
  ALL_DIMENSIONS_WITHIN_BUDGET,
  FLEET_COMPOSITE_RULE,
  FLEET_COMFORT_TARGETS,
  FLEET_COMFORT_THRESHOLDS,
  FLEET_COMFORT_VERDICTS,
  FLEET_FIDELITY_TARGETS,
  FLEET_FIDELITY_VERDICTS,
  FLEET_MISSION_ID,
  FLEET_OBJECTIVE_DEFAULT_WINDOW_TICKS,
  FLEET_OBJECTIVE_ID,
  FLEET_OBJECTIVE_LIMITS,
  FLEET_OBJECTIVE_MAX_WINDOW_TICKS,
  FLEET_OBJECTIVE_MISSION_ID,
  FLEET_OBJECTIVE_OUTCOMES,
  FLEET_OBJECTIVE_REASONS,
  FLEET_OBJECTIVE_REFUSAL_REASONS,
  FLEET_OBJECTIVE_SCHEMA,
  FLEET_REQUEST_STATUSES,
  FLEET_SERVICE_TARGETS,
  FLEET_SERVICE_VERDICTS,
  MISSION_DIFFICULTY_TARGETS,
  createFleetChallengeBriefing,
  evaluateFleetChallenge,
  fleetChallengeBriefing,
  fleetCompositeRule,
  fleetComfortVerdicts,
  fleetDimensionIds,
  fleetFidelityVerdicts,
  fleetMissionGate,
  fleetMissionReasons,
  fleetMissionOutcomes,
  fleetRequestStatuses,
  fleetServiceVerdicts,
  missionTargetFor,
} from '../src/sim/missions/fleet-challenge-objective.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalClone,
} from './helpers/index.mjs';

const ENGINE_VERSION = 'engine:331';
const PROFILE_ID = 'profile:academy:331';
const HABIT_KEY = 'following_time_headway';

function assertFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true);
  for (const key of Object.keys(value)) assertFrozen(value[key], seen);
}

function assertReadOnly(result) {
  assert.equal(result.readOnly, true);
  assert.equal(result.profileWrites, 0);
  assert.equal(result.learningJobs, 0);
  assert.equal(result.xpWrites, 0);
  assert.equal(result.fleetWrites, 0);
  assert.deepEqual(result.sideEffects, EVALUATOR_SIDE_EFFECTS);
  assert.equal('hudScore' in result, false);
  assert.equal('styleScore' in result, false);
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
      evidence: options.evidence ?? { source: 'test:331', key, segmentId },
      segmentId,
    }],
  };
  const result = store.derive(delta);
  assert.equal(result.ok, true, `derive failed: ${result.reason}`);
  return result.version;
}

function rehashVersion(version) {
  const { checksum: _checksum, ...content } = mutable(version);
  return { ...content, checksum: computeProfileVersionChecksum(content) };
}

/* -------------------------------------------------------------------------- */
/* Shared real profile + fleet fixtures                                       */
/* -------------------------------------------------------------------------- */

function createFixtureWorld() {
  const store = newProfileStore();
  const base = createBase(store, PROFILE_ID, 'v0');
  const stale = deriveLearned(store, base, HABIT_KEY, 2.1, 'seg:stale:1');
  const registry = createFleetRegistry({
    schemaVersion: 1,
    units: 'SI',
    sessionId: 'session:331',
    scenarioId: 'scenario:331',
    namespace: 'ns:331',
    worldEpoch: 3,
    seed: 331,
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
  const context = {
    sessionId: 'session:331',
    worldEpoch: 3,
    learningEpoch: 1,
  };
  return { store, base, stale, registry, vehicles, taxis, civilians, context };
}

function buildCityInput(world, overrides = {}) {
  const {
    context = world.context,
    visibleVehicleIds = [
      world.taxis[0].vehicleId,
      world.taxis[1].vehicleId,
      world.taxis[2].vehicleId,
      world.civilians[0].vehicleId,
    ],
    rides = world.taxis.slice(0, 8).map((taxi, index) => ({
      rideId: `ride:331:${index + 1}`,
      taxiId: taxi.vehicleId,
      state: 'COMPLETED',
      reason: null,
      totalCostSeconds: 100 + index * 10,
      sessionId: context.sessionId,
      worldEpoch: context.worldEpoch,
      learningEpoch: context.learningEpoch,
      tick: 1200 + index,
    })),
    vehicles = world.vehicles,
    baseVersion = world.base,
    profileVersionId = world.base.versionId,
  } = overrides;
  const profileParameters = overrides.profileParameters ?? baseVersion.parameters;
  const versions = overrides.versions ?? [
    {
      profileId: profileVersionId === world.base.versionId ? PROFILE_ID : PROFILE_ID,
      versionId: baseVersion.versionId,
      parameters: mutable(baseVersion.parameters),
    },
  ];
  const taxisCount = vehicles.filter((vehicle) => vehicle.driverKind === 'TAXI').length;
  const civiliansCount = vehicles.filter((vehicle) => vehicle.driverKind === 'CIVILIAN').length;
  return {
    context,
    profile: {
      profileId: PROFILE_ID,
      versionId: profileVersionId,
      parameters: mutable(profileParameters),
    },
    versions,
    fleet: {
      taxis: overrides.taxisCount ?? taxisCount,
      civilians: overrides.civiliansCount ?? civiliansCount,
      vehicles: mutable(vehicles),
    },
    observation: {
      windowTicks: overrides.windowTicks ?? 43200,
      visibleVehicleIds: [...visibleVehicleIds],
    },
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

function baseCityFact(world) {
  return {
    profileId: PROFILE_ID,
    versionId: world.base.versionId,
    parameters: mutable(world.base.parameters),
  };
}

function staleCityFact(world) {
  return {
    profileId: PROFILE_ID,
    versionId: world.stale.versionId,
    parameters: mutable(world.stale.parameters),
  };
}

function allDifferentParameters(parameters) {
  const out = {};
  for (const [key, value] of Object.entries(parameters)) {
    const definition = getParameter(key);
    let candidate;
    if (value + 1 <= definition.max) candidate = value + 1;
    else if (value - 1 >= definition.min) candidate = value - 1;
    else if (value + (definition.max - value) / 2 !== value) candidate = value + (definition.max - value) / 2;
    else candidate = value - (value - definition.min) / 2;
    assert.notEqual(candidate, value, `cannot create differing value for ${key}`);
    assert.equal(validateParameterValue(key, candidate).ok, true, `invalid differing value for ${key}`);
    out[key] = candidate;
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* City copies you                                                            */
/* -------------------------------------------------------------------------- */

test('city objective contract: schema, limits, closed verdicts and refusal codes match Docs/MISSIONS.md §4.4', () => {
  assert.equal(CITY_OBJECTIVE_SCHEMA, 'city-objective-v1');
  assert.equal(CITY_OBJECTIVE_MISSION_ID, 'campaign-6-city-copies-you');
  assert.equal(CITY_OBJECTIVE_LIMITS.vehicles, 70);
  assert.equal(CITY_OBJECTIVE_LIMITS.rides, 1024);
  assert.equal(CITY_OBJECTIVE_LIMITS.parametersPerVersion, 96);
  assert.equal(CITY_OBJECTIVE_LIMITS.windowTicks, 10368000);
  assert.equal(CITY_OBJECTIVE_LIMITS.valueEpsilon, 1e-9);
  assert.deepEqual([...CITY_OBJECTIVE_FIDELITY_VERDICTS], ['EXACT', 'PARTIAL', 'NONE']);
  assert.deepEqual([...CITY_OBJECTIVE_CONSEQUENCE_VERDICTS], ['CLEAN', 'HARMFUL', 'NO_SERVICE']);
  assert.deepEqual([...CITY_OBJECTIVE_ATTRIBUTABLE_FAILURE_REASONS], ['TAXI_DAMAGED', 'TAXI_BLOCKED']);
  assert.deepEqual(cityFidelityVerdicts, CITY_OBJECTIVE_FIDELITY_VERDICTS);
  assert.deepEqual(cityConsequenceVerdicts, CITY_OBJECTIVE_CONSEQUENCE_VERDICTS);
  assert.deepEqual([...CITY_ATTRIBUTABLE_FAILURE_REASONS], ['TAXI_DAMAGED', 'TAXI_BLOCKED']);
  assert.deepEqual([...CITY_OBJECTIVE_MISSION_REASONS], ['NO_RIDES']);
  assert.deepEqual(cityMissionReasons, CITY_OBJECTIVE_MISSION_REASONS);
  assert.deepEqual([...cityMissionOutcomes], ['PROGRESS', 'NO_PROGRESS']);
  assert.equal(CITY_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, 'MISSING_FIELD');
  assert.equal(CITY_OBJECTIVE_REFUSAL_REASONS.VISIBLE_VEHICLE_UNKNOWN, 'VISIBLE_VEHICLE_UNKNOWN');
  assert.equal(evaluateCityMission, evaluateCityObjective);
  assert.equal(cityMissionGate, cityObjectiveGate);
});

test('city objective evaluates the whole real fleet, splits invisible exposure and keeps camera observation-only', () => {
  const world = createFixtureWorld();
  const input = buildCityInput(world);
  const snapshot = canonicalClone(input);
  const result = evaluateCityObjective(input);
  assertFrozen(result);
  assertReadOnly(result);
  assertCanonicalEqual(input, snapshot, 'city evaluator must not mutate input');
  assert.equal(result.ok, true);
  assert.equal(result.schema, CITY_OBJECTIVE_SCHEMA);
  assert.equal(result.version, MISSION_EVALUATORS_VERSION);
  assert.equal(result.profileId, PROFILE_ID);
  assert.equal(result.profileVersionId, world.base.versionId);
  assert.deepEqual(result.context, world.context);
  assert.equal(result.coverage.evaluatedVehicles, 40);
  assert.equal(result.coverage.taxis, 20);
  assert.equal(result.coverage.civilians, 20);
  assert.equal(result.coverage.complete, true);
  assert.equal(result.coverage.omittedVehicles, 0);
  assert.equal(result.observation.visibleVehicles, 4);
  assert.equal(result.observation.invisibleVehicles, 36);
  assert.equal(result.observation.visibleVehicleIds.length, 4);
  assert.equal(result.exposure.totalRides, 8);
  assert.equal(result.exposure.visibleRides, 3);
  assert.equal(result.exposure.invisibleRides, 5);
  assert.ok(result.exposure.invisibleSeconds > result.exposure.visibleSeconds);
  assertClose(result.exposure.visibleFraction + result.exposure.invisibleFraction, 1);
  assert.equal(result.exposure.visibleFraction, result.exposure.visibleSeconds / result.exposure.totalSeconds);
  assert.equal(result.exposure.invisibleRideFraction, 5 / 8);
  assert.equal(result.exposure.deliveredSeconds, result.exposure.totalSeconds);
  assert.equal(result.exposure.missedSeconds, 0);
  assert.equal(result.exposure.invisibleServedTaxis, 5);
  assert.equal(result.fidelity.verdict, 'EXACT');
  assert.equal(result.fidelity.matchedVehicles, 40);
  assert.equal(result.fidelity.matchedCells, 40 * 24);
  assert.equal(result.fidelity.totalCells, 40 * 24);
  assert.equal(result.fidelity.matchedFraction, 1);
  assert.equal(result.fidelity.versionAdoption.activeVersionVehicles, 40);
  assert.equal(result.consequences.verdict, 'CLEAN');
  assert.equal(result.consequences.completedRides, 8);
  assert.equal(result.consequences.attributableFailures, 0);
  assert.equal(result.vehicles.length, 40);
  assert.equal(result.vehicles.every((row) => row.fidelity.matched && row.visible === result.observation.visibleVehicleIds.includes(row.vehicleId)), true);
  assert.equal(result.observationLinks.length, 9);
  assert.equal(result.observationLinks[0].type, MISSION_OBSERVATION_EVENT_TYPES.PROFILE_ACTIVATE);
  assert.equal(result.observationLinks[0].versionId, world.base.versionId);
  assert.equal(result.observationLinks.filter((link) => link.type === MISSION_OBSERVATION_EVENT_TYPES.DROPOFF).length, 8);
  assert.equal(result.gate, 'PROGRESS');
  assert.equal(result.gateReason, null);
  const gate = cityObjectiveGate(result);
  assert.equal(gate.gate, 'PROGRESS');
  assert.equal(gate.reason, null);
  assert.equal(gate.completed, true);
  assert.equal(gate.fidelityVerdict, 'EXACT');
  assert.equal(gate.consequenceVerdict, 'CLEAN');
  assert.equal(result.fleetWrites, 0);
  assert.equal(world.registry.state(world.taxis[0].vehicleId).appliedProfileVersion, world.base.versionId);

  // Camera set only changes visibility/exposure split; the whole fleet stays evaluated.
  const hidden = buildCityInput(world, { visibleVehicleIds: [] });
  const hiddenResult = evaluateCityObjective(hidden);
  assert.equal(hiddenResult.ok, true);
  assert.equal(hiddenResult.coverage.evaluatedVehicles, 40);
  assert.equal(hiddenResult.coverage.complete, true);
  assert.equal(hiddenResult.observation.visibleVehicles, 0);
  assert.equal(hiddenResult.observation.invisibleVehicles, 40);
  assert.equal(hiddenResult.exposure.visibleSeconds, 0);
  assert.equal(hiddenResult.exposure.invisibleSeconds, hiddenResult.exposure.totalSeconds);
  assert.equal(hiddenResult.exposure.invisibleRides, 8);
  assert.equal(hiddenResult.fidelity.verdict, 'EXACT');
  assert.equal(hiddenResult.consequences.verdict, 'CLEAN');
  assert.equal(hiddenResult.gate, 'PROGRESS');
  assert.deepEqual(hiddenResult.fidelity.parameters, result.fidelity.parameters);
  assert.deepEqual(
    hiddenResult.vehicles.map((row) => [row.vehicleId, row.fidelity.matched, row.outcome.rides]),
    result.vehicles.map((row) => [row.vehicleId, row.fidelity.matched, row.outcome.rides]),
  );

  // Determinism for identical facts.
  assertDeterministic(() => evaluateCityObjective(buildCityInput(world)), (a, b) => {
    assertCanonicalEqual(a, b);
  });

  // Full immutable store version records are accepted as version facts and checksum-verified.
  const fullRecordInput = buildCityInput(world);
  fullRecordInput.profile = mutable(world.base);
  fullRecordInput.versions = [mutable(world.base)];
  const fullRecordResult = evaluateCityObjective(fullRecordInput);
  assert.equal(fullRecordResult.ok, true);
  assert.equal(fullRecordResult.fidelity.verdict, 'EXACT');
  const tamperedRecordInput = buildCityInput(world);
  tamperedRecordInput.profile = mutable(world.base);
  tamperedRecordInput.versions = [mutable(world.base)];
  tamperedRecordInput.versions[0].parameters[HABIT_KEY] = 2.2;
  assert.equal(
    evaluateCityObjective(tamperedRecordInput).reason,
    CITY_OBJECTIVE_REFUSAL_REASONS.CHECKSUM_MISMATCH,
  );
});

test('city objective keeps imitation and consequences separate: exact+harmful, partial+clean, none+clean', () => {
  const world = createFixtureWorld();
  const baseFact = baseCityFact(world);
  const staleFact = staleCityFact(world);

  // Risky exact style with attributable failures: EXACT + HARMFUL, gate still progresses.
  const harmfulRides = world.taxis.slice(0, 6).map((taxi, index) => ({
    rideId: `ride:harm:${index}`,
    taxiId: taxi.vehicleId,
    state: index < 2 ? 'COMPLETED' : index === 2 || index === 3 ? 'FAILED' : index === 4 ? 'CANCELLED' : 'COMPLETED',
    reason: index === 2 ? 'TAXI_DAMAGED' : index === 3 ? 'TAXI_BLOCKED' : index === 4 ? 'PASSENGER_CANCELLED' : null,
    totalCostSeconds: 200 + index * 10,
    ...world.context,
    tick: 1500 + index,
  }));
  const harmful = evaluateCityObjective(buildCityInput(world, { rides: harmfulRides }));
  assert.equal(harmful.ok, true);
  assert.equal(harmful.fidelity.verdict, 'EXACT');
  assert.equal(harmful.consequences.verdict, 'HARMFUL');
  assert.equal(harmful.consequences.completedRides, 3);
  assert.equal(harmful.consequences.failedRides, 2);
  assert.equal(harmful.consequences.cancelledRides, 1);
  assert.equal(harmful.consequences.attributableFailures, 2);
  assert.equal(harmful.consequences.visible.attributableFailures, 1);
  assert.equal(harmful.consequences.invisible.attributableFailures, 1);
  assert.equal(harmful.exposure.totalRides, 6);
  assert.equal(harmful.exposure.missedSeconds, harmful.exposure.totalSeconds - harmful.exposure.deliveredSeconds);
  assert.equal(harmful.consequences.failureReasons.some((row) => row.reason === 'TAXI_DAMAGED' && row.count === 1), true);
  assert.equal(harmful.observationLinks.filter((link) => link.type === MISSION_OBSERVATION_EVENT_TYPES.INCIDENT).length, 2);
  assert.equal(harmful.gate, 'PROGRESS');
  assert.equal(cityObjectiveGate(harmful).gate, 'PROGRESS');

  // Partially updated fleet: one stale parameter on six vehicles => PARTIAL + CLEAN.
  const partialVehicles = world.vehicles.map((vehicle, index) => ({
    ...vehicle,
    appliedProfileVersion: index >= 34 ? world.stale.versionId : world.base.versionId,
  }));
  const partial = evaluateCityObjective(buildCityInput(world, {
    vehicles: partialVehicles,
    versions: [baseFact, staleFact],
  }));
  assert.equal(partial.ok, true);
  assert.equal(partial.fidelity.verdict, 'PARTIAL');
  assert.equal(partial.fidelity.matchedVehicles, 34);
  assert.equal(partial.fidelity.matchedCells, 40 * 24 - 6);
  assert.ok(partial.fidelity.matchedFraction > 0 && partial.fidelity.matchedFraction < 1);
  assert.equal(partial.fidelity.versionAdoption.activeVersionVehicles, 34);
  assert.deepEqual(partial.fidelity.versionAdoption.otherVersions, [{ versionId: world.stale.versionId, vehicles: 6 }]);
  assert.equal(partial.consequences.verdict, 'CLEAN');
  assert.equal(cityObjectiveGate(partial).gate, 'PROGRESS');

  // No parameter matches on any vehicle => NONE + CLEAN.
  const farParameters = allDifferentParameters(world.base.parameters);
  const farFact = {
    profileId: PROFILE_ID,
    versionId: 'v-far',
    parameters: farParameters,
  };
  const farVehicles = world.vehicles.map((vehicle) => ({
    ...vehicle,
    appliedProfileVersion: farFact.versionId,
  }));
  const none = evaluateCityObjective(buildCityInput(world, {
    vehicles: farVehicles,
    versions: [baseFact, farFact],
  }));
  assert.equal(none.ok, true);
  assert.equal(none.fidelity.verdict, 'NONE');
  assert.equal(none.fidelity.matchedCells, 0);
  assert.equal(none.fidelity.matchedFraction, 0);
  assert.equal(none.consequences.verdict, 'CLEAN');
  assert.equal(cityObjectiveGate(none).gate, 'PROGRESS');
});

test('city objective reports NO_RIDES lazily: fleet still evaluated but gate does not advance', () => {
  const world = createFixtureWorld();
  const result = evaluateCityObjective(buildCityInput(world, { rides: [] }));
  assert.equal(result.ok, true);
  assert.equal(result.coverage.evaluatedVehicles, 40);
  assert.equal(result.coverage.complete, true);
  assert.equal(result.exposure.totalRides, 0);
  assert.equal(result.exposure.totalSeconds, 0);
  assert.equal(result.exposure.visibleFraction, null);
  assert.equal(result.exposure.invisibleFraction, null);
  assert.equal(result.exposure.invisibleRideFraction, null);
  assert.equal(result.consequences.verdict, 'NO_SERVICE');
  assert.equal(result.consequences.harmRate, null);
  assert.equal(result.fidelity.verdict, 'EXACT');
  assert.equal(result.gate, 'NO_PROGRESS');
  assert.equal(result.gateReason, 'NO_RIDES');
  const gate = cityObjectiveGate(result);
  assert.equal(gate.gate, 'NO_PROGRESS');
  assert.equal(gate.reason, 'NO_RIDES');
  assert.equal(gate.completed, false);
  assert.equal(result.observationLinks.length, 1);
});

test('city objective refuses foreign profile versions, bad activation or epoch-reset evidence fail-closed', () => {
  const world = createFixtureWorld();
  const baseInput = buildCityInput(world);
  const expectReason = (input, reason, field = undefined) => {
    const result = evaluateCityObjective(input);
    assert.equal(result.ok, false, `expected refusal ${reason}`);
    assert.equal(result.reason, reason);
    if (field !== undefined) assert.equal(result.field, field);
    assertReadOnly(result);
    assert.equal(result.gate, 'NO_PROGRESS');
    assertFrozen(result);
  };

  // Foreign profile version and parameter key-set mismatch.
  const foreignVersion = mutable(baseInput);
  const stale = mutable(staleCityFact(world));
  stale.profileId = 'profile:foreign';
  foreignVersion.versions.push(stale);
  expectReason(foreignVersion, CITY_OBJECTIVE_REFUSAL_REASONS.FOREIGN_PROFILE_VERSION);

  const missingKey = mutable(baseInput);
  delete missingKey.versions[0].parameters[HABIT_KEY];
  expectReason(missingKey, CITY_OBJECTIVE_REFUSAL_REASONS.PARAMETER_SET_MISMATCH);

  const missingPlayerVersion = mutable(baseInput);
  missingPlayerVersion.versions = [staleCityFact(world)];
  missingPlayerVersion.profile = { ...missingPlayerVersion.profile, versionId: 'v0', parameters: mutable(world.base.parameters) };
  expectReason(missingPlayerVersion, CITY_OBJECTIVE_REFUSAL_REASONS.PLAYER_VERSION_MISSING);

  const duplicateVersion = mutable(baseInput);
  duplicateVersion.versions.push(baseCityFact(world));
  expectReason(duplicateVersion, CITY_OBJECTIVE_REFUSAL_REASONS.DUPLICATE_VERSION);

  // Unknown/missing/out-of-range parameter values.
  const unknownParam = mutable(baseInput);
  unknownParam.profile.parameters.not_a_parameter = 1;
  expectReason(unknownParam, CITY_OBJECTIVE_REFUSAL_REASONS.UNKNOWN_PARAMETER);

  const invalidParam = mutable(baseInput);
  invalidParam.profile.parameters[HABIT_KEY] = -100;
  expectReason(invalidParam, CITY_OBJECTIVE_REFUSAL_REASONS.PARAMETER_VALUE_INVALID);

  // Activation must be the player's exact version and cover every fleet actor.
  const foreignActivationVersion = mutable(baseInput);
  foreignActivationVersion.activation.versionId = world.stale.versionId;
  expectReason(foreignActivationVersion, CITY_OBJECTIVE_REFUSAL_REASONS.ACTIVATION_VERSION_MISMATCH);

  const foreignActivationProfile = mutable(baseInput);
  foreignActivationProfile.activation.profileId = 'profile:foreign';
  expectReason(foreignActivationProfile, CITY_OBJECTIVE_REFUSAL_REASONS.ACTIVATION_PROFILE_MISMATCH);

  const partialActivation = mutable(baseInput);
  partialActivation.activation.vehiclesUpdated = 39;
  expectReason(partialActivation, CITY_OBJECTIVE_REFUSAL_REASONS.ACTIVATION_INCOMPLETE);

  // Profile change / epoch reset invalidates old activation, old ride context and out-of-window effects.
  const oldEpochActivation = mutable(baseInput);
  oldEpochActivation.activation.worldEpoch = 2;
  expectReason(oldEpochActivation, CITY_OBJECTIVE_REFUSAL_REASONS.INCOMPATIBLE_EPOCH);

  const oldSessionActivation = mutable(baseInput);
  oldSessionActivation.activation.sessionId = 'session:old';
  expectReason(oldSessionActivation, CITY_OBJECTIVE_REFUSAL_REASONS.INCOMPATIBLE_SESSION);

  const oldRideEpoch = mutable(baseInput);
  oldRideEpoch.rides[0].worldEpoch = 2;
  expectReason(oldRideEpoch, CITY_OBJECTIVE_REFUSAL_REASONS.INCOMPATIBLE_EPOCH);

  const oldRideLearningEpoch = mutable(baseInput);
  oldRideLearningEpoch.rides[1].learningEpoch = 0;
  expectReason(oldRideLearningEpoch, CITY_OBJECTIVE_REFUSAL_REASONS.INCOMPATIBLE_EPOCH);

  const oldRideSession = mutable(baseInput);
  oldRideSession.rides[0].sessionId = 'session:old';
  expectReason(oldRideSession, CITY_OBJECTIVE_REFUSAL_REASONS.INCOMPATIBLE_SESSION);

  const preActivationRide = mutable(baseInput);
  preActivationRide.rides[0].tick = 999;
  expectReason(preActivationRide, CITY_OBJECTIVE_REFUSAL_REASONS.EVIDENCE_OUTSIDE_WINDOW);

  const postWindowRide = mutable(baseInput);
  postWindowRide.rides[0].tick = 1000 + 43200 + 1;
  expectReason(postWindowRide, CITY_OBJECTIVE_REFUSAL_REASONS.EVIDENCE_OUTSIDE_WINDOW);
});

test('city objective refuses any input that could hide a fleet vehicle, a ride or smuggle presentation data', () => {
  const world = createFixtureWorld();
  const baseInput = buildCityInput(world);
  const expectReason = (input, reason) => {
    const result = evaluateCityObjective(input);
    assert.equal(result.ok, false, `expected refusal ${reason}`);
    assert.equal(result.reason, reason);
    assertReadOnly(result);
    assertFrozen(result);
  };

  // Fleet counts/list mismatches and duplicate vehicles.
  const incomplete = mutable(baseInput);
  incomplete.fleet.vehicles.pop();
  expectReason(incomplete, CITY_OBJECTIVE_REFUSAL_REASONS.FLEET_COUNTS_MISMATCH);

  const wrongTaxiCount = mutable(baseInput);
  wrongTaxiCount.fleet.taxis = 19;
  expectReason(wrongTaxiCount, CITY_OBJECTIVE_REFUSAL_REASONS.FLEET_COUNTS_MISMATCH);

  const duplicateVehicle = mutable(baseInput);
  duplicateVehicle.fleet.vehicles[1].vehicleId = duplicateVehicle.fleet.vehicles[0].vehicleId;
  expectReason(duplicateVehicle, CITY_OBJECTIVE_REFUSAL_REASONS.DUPLICATE_VEHICLE);

  const unknownVersion = mutable(baseInput);
  unknownVersion.fleet.vehicles[0].appliedProfileVersion = 'version:missing';
  expectReason(unknownVersion, CITY_OBJECTIVE_REFUSAL_REASONS.APPLIED_VERSION_MISSING);

  const badKind = mutable(baseInput);
  badKind.fleet.vehicles[0].driverKind = 'BOAT';
  expectReason(badKind, CITY_OBJECTIVE_REFUSAL_REASONS.INVALID_DRIVER_KIND);

  const badClass = mutable(baseInput);
  badClass.fleet.vehicles[0].classId = 'truck';
  expectReason(badClass, CITY_OBJECTIVE_REFUSAL_REASONS.INVALID_CLASS_ID);

  const badMode = mutable(baseInput);
  badMode.fleet.vehicles[0].controlMode = 'REMOTE';
  expectReason(badMode, CITY_OBJECTIVE_REFUSAL_REASONS.INVALID_CONTROL_MODE);

  const noTaxis = mutable(baseInput);
  noTaxis.fleet.taxis = 0;
  expectReason(noTaxis, CITY_OBJECTIVE_REFUSAL_REASONS.NO_TAXIS);

  const overLimit = mutable(baseInput);
  overLimit.fleet.taxis = 40;
  overLimit.fleet.civilians = 31;
  expectReason(overLimit, CITY_OBJECTIVE_REFUSAL_REASONS.FLEET_LIMIT);

  // Camera cannot hide vehicles or inject foreign IDs.
  const unknownVisible = mutable(baseInput);
  unknownVisible.observation.visibleVehicleIds.push('vehicle:unknown');
  expectReason(unknownVisible, CITY_OBJECTIVE_REFUSAL_REASONS.VISIBLE_VEHICLE_UNKNOWN);

  const duplicateVisible = mutable(baseInput);
  duplicateVisible.observation.visibleVehicleIds.push(duplicateVisible.observation.visibleVehicleIds[0]);
  expectReason(duplicateVisible, CITY_OBJECTIVE_REFUSAL_REASONS.DUPLICATE_VISIBLE_VEHICLE);

  const bigWindow = mutable(baseInput);
  bigWindow.observation.windowTicks = CITY_OBJECTIVE_LIMITS.windowTicks + 1;
  expectReason(bigWindow, CITY_OBJECTIVE_REFUSAL_REASONS.WINDOW_LIMIT);

  const zeroWindow = mutable(baseInput);
  zeroWindow.observation.windowTicks = 0;
  expectReason(zeroWindow, CITY_OBJECTIVE_REFUSAL_REASONS.INVALID_WINDOW);

  // Ride integrity: evaluated taxi only, terminal states only, closed reasons, limit.
  const civilian = world.civilians[0];
  const civilianRide = mutable(baseInput);
  civilianRide.rides[0].taxiId = civilian.vehicleId;
  expectReason(civilianRide, CITY_OBJECTIVE_REFUSAL_REASONS.RIDE_TAXI_UNKNOWN);

  const unknownTaxi = mutable(baseInput);
  unknownTaxi.rides[0].taxiId = 'taxi:foreign';
  expectReason(unknownTaxi, CITY_OBJECTIVE_REFUSAL_REASONS.RIDE_TAXI_UNKNOWN);

  const openRide = mutable(baseInput);
  openRide.rides[0].state = 'TO_PICKUP';
  expectReason(openRide, CITY_OBJECTIVE_REFUSAL_REASONS.RIDE_NOT_TERMINAL);

  const completedWithReason = mutable(baseInput);
  completedWithReason.rides[0].reason = 'TAXI_DAMAGED';
  expectReason(completedWithReason, CITY_OBJECTIVE_REFUSAL_REASONS.INVALID_RIDE_REASON);

  const failedWithoutReason = mutable(baseInput);
  failedWithoutReason.rides[0].state = 'FAILED';
  failedWithoutReason.rides[0].reason = null;
  expectReason(failedWithoutReason, CITY_OBJECTIVE_REFUSAL_REASONS.INVALID_RIDE_REASON);

  const duplicateRide = mutable(baseInput);
  duplicateRide.rides[1].rideId = duplicateRide.rides[0].rideId;
  expectReason(duplicateRide, CITY_OBJECTIVE_REFUSAL_REASONS.DUPLICATE_RIDE);

  const badCost = mutable(baseInput);
  badCost.rides[0].totalCostSeconds = -1;
  expectReason(badCost, CITY_OBJECTIVE_REFUSAL_REASONS.INVALID_NUMBER);

  const tooManyRides = mutable(baseInput);
  tooManyRides.rides = Array.from({ length: CITY_OBJECTIVE_LIMITS.rides + 1 }, (_, index) => ({
    rideId: `ride:limit:${index}`,
    taxiId: world.taxis[0].vehicleId,
    state: 'COMPLETED',
    reason: null,
    totalCostSeconds: 10,
  }));
  expectReason(tooManyRides, CITY_OBJECTIVE_REFUSAL_REASONS.RIDE_LIMIT);

  const tooManyParams = mutable(baseInput);
  const bloated = {};
  for (let index = 0; index < CITY_OBJECTIVE_LIMITS.parametersPerVersion + 1; index += 1) {
    bloated[`extra_${index}`] = 1;
  }
  tooManyParams.profile.parameters = bloated;
  expectReason(tooManyParams, CITY_OBJECTIVE_REFUSAL_REASONS.PARAMETER_LIMIT);

  // Missing fields and forbidden score/presentation inputs.
  expectReason({}, CITY_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD);
  const missingContext = mutable(baseInput);
  delete missingContext.context;
  expectReason(missingContext, CITY_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD);
  const missingObservation = mutable(baseInput);
  delete missingObservation.observation;
  expectReason(missingObservation, CITY_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD);

  for (const field of ['styleScore', 'hudScore', 'score', 'rating', 'styleFidelity']) {
    expectReason({ ...mutable(baseInput), [field]: 5 }, CITY_OBJECTIVE_REFUSAL_REASONS.STYLE_SCORE_INPUT_REJECTED);
  }
  for (const field of ['camera', 'hud', 'renderer', 'frame']) {
    expectReason({ ...mutable(baseInput), [field]: {} }, CITY_OBJECTIVE_REFUSAL_REASONS.PRESENTATION_INPUT_REJECTED);
  }
  expectReason({ ...mutable(baseInput), unknownField: 1 }, CITY_OBJECTIVE_REFUSAL_REASONS.UNKNOWN_FIELD);
});

/* -------------------------------------------------------------------------- */
/* Changing a habit                                                           */
/* -------------------------------------------------------------------------- */

function habitInput(store, profileId = PROFILE_ID, key = HABIT_KEY, historyOverride = undefined) {
  return {
    profileId,
    key,
    history: historyOverride ?? store.getHistory(profileId),
  };
}

function habitHistory(values, store) {
  let current = createBase(store, PROFILE_ID, 'v0');
  for (let index = 0; index < values.length; index += 1) {
    current = deriveLearned(store, current, HABIT_KEY, values[index], `habit-seg:${index + 1}`);
  }
  return store.getHistory(PROFILE_ID);
}

test('habit objective contract: schema, policy, directions, statuses and closed refusal codes match Docs/MISSIONS.md §4.5', () => {
  assert.equal(HABIT_OBJECTIVE_SCHEMA, 'habit-objective-v1');
  assert.equal(HABIT_MISSION_ID, 'campaign-7-changing-a-habit');
  assert.deepEqual(HABIT_OBJECTIVE, {
    objectiveId: 'distinct-versions',
    kind: 'DISTINCT_PROFILE_VERSIONS',
    target: 2,
  });
  assert.equal(HABIT_POLICY.stepsToReplace, 3);
  assert.equal(HABIT_POLICY.stepsToReverse, 2);
  assert.equal(HABIT_LIMITS.versions, 128);
  assert.equal(HABIT_LIMITS.idCodeUnits, 256);
  assert.equal(HABIT_LIMITS.tokenCodeUnits, 256);
  assert.equal(HABIT_LIMITS.valueEpsilon, 1e-9);
  assert.deepEqual([...HABIT_DIRECTIONS], ['INCREASE', 'DECREASE', 'NONE']);
  assert.deepEqual(habitDirections, HABIT_DIRECTIONS);
  assert.deepEqual([...habitStatuses], ['REPLACED', 'BUILDING', 'NO_DEMONSTRATIONS', 'REJECTED']);
  assert.deepEqual([...habitRejectionCodes], [
    'INVALID_INPUT', 'HISTORY_LIMIT', 'PROFILE_MISMATCH', 'NO_BASE_VERSION',
    'DUPLICATE_VERSION', 'MISSING_INTERMEDIATE_VERSION', 'ENGINE_VERSION_MISMATCH',
    'VERSION_WITHOUT_KEY', 'DEMONSTRATION_WITHOUT_EVIDENCE', 'CHECKSUM_MISMATCH',
    'VALUE_MISMATCH',
  ]);
  assert.deepEqual(
    Object.values(HABIT_OBJECTIVE_REFUSAL_REASONS),
    [...habitRejectionCodes],
  );
  assert.deepEqual([...habitMissionReasons], ['NO_DEMONSTRATIONS', 'TENDENCY_NOT_REPLACED']);
  assert.deepEqual([...habitMissionOutcomes], ['PROGRESS', 'NO_PROGRESS']);
  assert.equal(evaluateHabitMission, evaluateHabitObjective);
  assert.equal(habitMissionGate, habitObjectiveGate);
});

test('habit objective replaces a tendency through real published profile versions and keeps provenance checksums', () => {
  const store = newProfileStore();
  const history = habitHistory([2.0, 2.1, 2.2, 2.3], store);
  const beforeVersions = store.listVersions(PROFILE_ID).length;
  const input = habitInput(store, PROFILE_ID, HABIT_KEY, history);
  const snapshot = canonicalClone(input);
  const result = evaluateHabitObjective(input);
  assertFrozen(result);
  assertReadOnly(result);
  assertCanonicalEqual(input, snapshot, 'habit evaluator must not mutate input');
  assert.equal(result.ok, true);
  assert.equal(result.schema, HABIT_OBJECTIVE_SCHEMA);
  assert.equal(result.missionId, HABIT_MISSION_ID);
  assert.equal(result.state, 'REPLACED');
  assert.equal(result.status, 'REPLACED');
  assert.equal(result.reason, null);
  assert.equal(result.unit, 's');
  assert.equal(result.trend.direction, 'INCREASE');
  assert.equal(result.trend.consecutiveSteps, 4);
  assert.equal(result.trend.longestRun, 4);
  assert.equal(result.trend.progress, 1);
  assert.equal(result.trend.replaced, true);
  assert.equal(result.trend.contradictions, 0);
  assert.equal(result.trend.absorbedContradictions, 0);
  assert.equal(result.trend.reversals, 0);
  assert.equal(result.trend.stepsToReplace, 3);
  assert.equal(result.trend.stepsToReverse, 2);
  assert.equal(result.comparison.baseVersionId, history[0].versionId);
  assert.equal(result.comparison.baseValue, 1.8);
  assert.equal(result.comparison.headVersionId, history[4].versionId);
  assertClose(result.comparison.headValue, 2.3);
  assertClose(result.comparison.change, 0.5);
  assertClose(result.comparison.signedChange, 0.5);
  assert.equal(result.comparison.direction, 'INCREASE');
  assert.equal(result.comparison.versions, 5);
  assert.equal(result.comparison.versionsCompared, 5);
  assert.equal(result.comparison.demonstrations, 4);
  assert.equal(result.comparison.demonstrationCount, 4);
  assert.equal(result.comparison.replaced, true);
  assert.equal(result.comparison.baseChecksum, history[0].checksum);
  assert.equal(result.comparison.headChecksum, history[4].checksum);
  const expectedValues = [2.0, 2.1, 2.2, 2.3];
  assert.equal(result.steps.length, 4);
  for (let index = 0; index < result.steps.length; index += 1) {
    const step = result.steps[index];
    const stored = history[index + 1];
    assert.equal(step.order, index + 1);
    assert.equal(step.depth, index + 1);
    assert.equal(step.versionId, stored.versionId);
    assert.equal(step.parentVersionId, history[index].versionId);
    assert.equal(step.checksum, stored.checksum);
    assert.equal(step.checksumVerified, true);
    assert.equal(verifyProfileVersionChecksum(stored).ok, true);
    assert.equal(step.segmentId, `habit-seg:${index + 1}`);
    assert.equal(step.interventionId, null);
    assert.equal(step.key, HABIT_KEY);
    assert.equal(step.unit, 's');
    assert.deepEqual(step.sourceSegmentIds, Array.from({ length: index + 1 }, (_, entry) => `habit-seg:${entry + 1}`));
    assertClose(step.previousValue, history[index].parameters[HABIT_KEY]);
    assertClose(step.newValue, expectedValues[index]);
    assert.equal(step.direction, 'INCREASE');
    assert.equal(step.trendDirection, 'INCREASE');
    assert.equal(step.consecutiveSteps, index + 1);
    assert.equal(step.absorbed, false);
    assert.equal(step.reversal, false);
    assertClose(step.totalChange, step.newValue - 1.8);
  }
  assert.equal(result.gate, 'PROGRESS');
  assert.equal(result.gateReason, null);
  const gate = habitObjectiveGate(result);
  assert.equal(gate.gate, 'PROGRESS');
  assert.equal(gate.reason, null);
  assert.equal(gate.completed, true);
  assert.equal(gate.satisfied, true);
  assert.equal(gate.outcome, 'PROGRESS');
  assert.equal(gate.replaced, true);
  assert.equal(gate.comparedVersions, 5);
  assert.equal(gate.demonstrations, 4);
  assert.equal(gate.direction, 'INCREASE');
  assert.equal(store.listVersions(PROFILE_ID).length, beforeVersions, 'habit evaluator must not write versions');

  assertDeterministic(() => evaluateHabitObjective(habitInput(store)), (a, b) => {
    assertCanonicalEqual(a, b);
  });
  // A single demonstration is BUILDING, not REPLACED, and never progresses.
  const storeSingle = newProfileStore();
  const singleHistory = habitHistory([2.0], storeSingle);
  const single = evaluateHabitObjective(habitInput(storeSingle, PROFILE_ID, HABIT_KEY, singleHistory));
  assert.equal(single.ok, true);
  assert.equal(single.state, 'BUILDING');
  assert.equal(single.trend.direction, 'INCREASE');
  assert.equal(single.trend.consecutiveSteps, 1);
  assert.equal(single.trend.replaced, false);
  assert.equal(single.gate, 'NO_PROGRESS');
  assert.equal(habitObjectiveGate(single).reason, 'TENDENCY_NOT_REPLACED');
});

test('habit objective absorbs one contradiction and reverses only after two consecutive contradictions', () => {
  const absorbedStore = newProfileStore();
  const absorbedHistory = habitHistory([2.0, 2.1, 2.2, 1.95], absorbedStore);
  const absorbed = evaluateHabitObjective(habitInput(absorbedStore, PROFILE_ID, HABIT_KEY, absorbedHistory));
  assert.equal(absorbed.ok, true);
  assert.equal(absorbed.state, 'REPLACED');
  assert.equal(absorbed.trend.direction, 'INCREASE');
  assert.equal(absorbed.trend.consecutiveSteps, 3);
  assert.equal(absorbed.trend.contradictions, 1);
  assert.equal(absorbed.trend.absorbedContradictions, 1);
  assert.equal(absorbed.trend.reversals, 0);
  assert.equal(absorbed.trend.replaced, true);
  const lastAbsorbed = absorbed.steps[3];
  assert.equal(lastAbsorbed.direction, 'DECREASE');
  assert.equal(lastAbsorbed.trendDirection, 'INCREASE');
  assert.equal(lastAbsorbed.consecutiveSteps, 3);
  assert.equal(lastAbsorbed.absorbed, true);
  assert.equal(lastAbsorbed.reversal, false);
  assertClose(lastAbsorbed.change, -0.25);
  assert.equal(absorbed.gate, 'PROGRESS');
  assert.equal(habitObjectiveGate(absorbed).gate, 'PROGRESS');

  // Two contradictions reverse the tendency; the reversed trend starts at 2 and needs one more.
  const reversedStore = newProfileStore();
  const fiveHistory = habitHistory([2.0, 2.1, 2.2, 1.95, 1.85], reversedStore);
  const flipped = evaluateHabitObjective(habitInput(reversedStore, PROFILE_ID, HABIT_KEY, fiveHistory));
  assert.equal(flipped.ok, true);
  assert.equal(flipped.state, 'BUILDING');
  assert.equal(flipped.trend.direction, 'DECREASE');
  assert.equal(flipped.trend.consecutiveSteps, 2);
  assert.equal(flipped.trend.reversals, 1);
  assert.equal(flipped.trend.absorbedContradictions, 1);
  assert.equal(flipped.trend.replaced, false);
  assert.equal(flipped.steps.filter((step) => step.reversal).length, 1);
  assert.equal(flipped.steps[4].reversal, true);
  assert.equal(flipped.steps[4].absorbed, false);
  assert.equal(flipped.steps[4].direction, 'DECREASE');
  assert.equal(flipped.steps[4].trendDirection, 'DECREASE');
  assert.equal(flipped.steps[4].consecutiveSteps, 2);
  assert.equal(flipped.gate, 'NO_PROGRESS');
  assert.equal(habitObjectiveGate(flipped).reason, 'TENDENCY_NOT_REPLACED');
  assert.equal(habitObjectiveGate(flipped).direction, 'DECREASE');

  // One more consistent demonstration reaches the replacement threshold.
  deriveLearned(reversedStore, fiveHistory[5], HABIT_KEY, 1.8, 'habit-seg:6');
  const sixHistory = reversedStore.getHistory(PROFILE_ID);
  const reversed = evaluateHabitObjective(habitInput(reversedStore, PROFILE_ID, HABIT_KEY, sixHistory));
  assert.equal(reversed.state, 'REPLACED');
  assert.equal(reversed.trend.direction, 'DECREASE');
  assert.equal(reversed.trend.consecutiveSteps, 3);
  assert.equal(reversed.trend.reversals, 1);
  assert.equal(reversed.gate, 'PROGRESS');
  assert.equal(habitObjectiveGate(reversed).gate, 'PROGRESS');
  assert.equal(habitObjectiveGate(reversed).direction, 'DECREASE');
});

test('habit objective reports NO_DEMONSTRATIONS and refuses inconsistent histories with closed codes', () => {
  const emptyStore = newProfileStore();
  createBase(emptyStore, PROFILE_ID, 'v0');
  const empty = evaluateHabitObjective(habitInput(emptyStore));
  assert.equal(empty.ok, true);
  assert.equal(empty.state, 'NO_DEMONSTRATIONS');
  assert.equal(empty.status, 'NO_DEMONSTRATIONS');
  assert.equal(empty.reason, 'NO_DEMONSTRATIONS');
  assert.equal(empty.trend.direction, 'NONE');
  assert.equal(empty.trend.consecutiveSteps, 0);
  assert.equal(empty.trend.replaced, false);
  assert.equal(empty.steps.length, 0);
  assert.equal(empty.comparison.versions, 1);
  assert.equal(empty.comparison.demonstrations, 0);
  assert.equal(empty.gate, 'NO_PROGRESS');
  const emptyGate = habitObjectiveGate(empty);
  assert.equal(emptyGate.gate, 'NO_PROGRESS');
  assert.equal(emptyGate.reason, 'NO_DEMONSTRATIONS');
  assert.equal(emptyGate.completed, false);

  const store = newProfileStore();
  const history = habitHistory([2.0, 2.1, 2.2], store);
  const [base, first, second, third] = history;
  const before = store.listVersions(PROFILE_ID).length;
  const codeOf = (input) => {
    const result = evaluateHabitObjective(input);
    assert.equal(result.ok, false);
    assert.equal(result.state, 'REJECTED');
    assert.equal(result.status, 'REJECTED');
    assert.equal(result.steps.length, 0);
    assert.equal(result.trend, null);
    assert.deepEqual(result.observationLinks, []);
    assertReadOnly(result);
    assert.equal(result.gate, 'NO_PROGRESS');
    assertFrozen(result);
    return result.reason;
  };
  const withHistory = (entries) => ({ profileId: PROFILE_ID, key: HABIT_KEY, history: entries });
  assert.equal(codeOf({ profileId: PROFILE_ID }), 'INVALID_INPUT');
  assert.equal(codeOf({ ...withHistory(history), styleScore: 3 }), 'INVALID_INPUT');
  assert.equal(codeOf({ ...withHistory(history), camera: {} }), 'INVALID_INPUT');
  assert.equal(codeOf(withHistory([])), 'NO_BASE_VERSION');
  assert.equal(codeOf(withHistory([mutable(first), mutable(second)])), 'NO_BASE_VERSION');
  assert.equal(codeOf(withHistory([mutable(base), mutable(first), mutable(first)])), 'DUPLICATE_VERSION');
  assert.equal(codeOf(withHistory([mutable(base), { ...mutable(first), profileId: 'profile:foreign' }])), 'PROFILE_MISMATCH');
  assert.equal(codeOf(withHistory([mutable(base), mutable(second)])), 'MISSING_INTERMEDIATE_VERSION');
  assert.equal(codeOf(withHistory([mutable(base), rehashVersion({ ...mutable(first), depth: 3 })])), 'MISSING_INTERMEDIATE_VERSION');

  const engineChanged = rehashVersion({ ...mutable(first), engineVersion: `${ENGINE_VERSION}-other` });
  assert.equal(codeOf(withHistory([mutable(base), engineChanged])), 'ENGINE_VERSION_MISMATCH');

  const baseWithoutKey = rehashVersion({
    ...mutable(base),
    parameters: Object.fromEntries(Object.entries(base.parameters).filter(([key]) => key !== HABIT_KEY)),
  });
  assert.equal(codeOf(withHistory([baseWithoutKey])), 'VERSION_WITHOUT_KEY');

  const noDelta = rehashVersion({
    ...mutable(first),
    delta: null,
    provenance: { ...mutable(first.provenance), segmentId: null },
    sourceSegmentIds: [],
  });
  assert.equal(codeOf(withHistory([mutable(base), noDelta])), 'DEMONSTRATION_WITHOUT_EVIDENCE');

  const noEvidence = mutable(first);
  delete noEvidence.delta.changes[0].evidence;
  assert.equal(codeOf(withHistory([mutable(base), rehashVersion(noEvidence)])), 'DEMONSTRATION_WITHOUT_EVIDENCE');

  const brokenChecksum = mutable(first);
  brokenChecksum.parameters[HABIT_KEY] = 2.05;
  assert.equal(codeOf(withHistory([mutable(base), brokenChecksum])), 'CHECKSUM_MISMATCH');

  const valueMismatch = mutable(second);
  valueMismatch.delta.changes[0].oldValue = 1.5;
  assert.equal(codeOf(withHistory([mutable(base), mutable(first), rehashVersion(valueMismatch)])), 'VALUE_MISMATCH');

  const toolong = Array.from({ length: HABIT_LIMITS.versions + 1 }, () => mutable(base));
  assert.equal(codeOf(withHistory(toolong)), 'HISTORY_LIMIT');
  assert.equal(codeOf(withHistory([mutable(base), mutable(first), mutable(third)])), 'MISSING_INTERMEDIATE_VERSION');
  assert.equal(store.listVersions(PROFILE_ID).length, before, 'refused habit input never writes the store');
});

/* -------------------------------------------------------------------------- */
/* Fleet challenge                                                            */
/* -------------------------------------------------------------------------- */

function makeMissionDefinition(overrides = {}) {
  const raw = {
    missionId: FLEET_OBJECTIVE_MISSION_ID,
    version: 1,
    titleKey: 'mission.campaign.fleet-challenge',
    objectives: [{
      objectiveId: FLEET_OBJECTIVE_ID,
      type: 'CLEAN_DROPOFFS',
      target: 3,
    }],
    rewards: [],
    replay: { profileSource: 'CURRENT', snapshotId: null, scenarioId: null },
    windowTicks: FLEET_OBJECTIVE_DEFAULT_WINDOW_TICKS,
    incidentBudget: 0,
    prerequisites: [],
    ...overrides,
  };
  const checked = validateMissionDefinition(raw);
  assert.equal(checked.ok, true, `mission definition invalid: ${checked.reason} ${checked.field}`);
  return checked.definition;
}

function createFleetFixture(world, briefingOverrides = {}) {
  const context = world.context;
  const briefing = createFleetChallengeBriefing({
    context,
    difficulty: 'NORMAL',
    startTick: 1000,
    windowTicks: FLEET_OBJECTIVE_DEFAULT_WINDOW_TICKS,
    incidentBudget: 0,
    profile: { profileId: PROFILE_ID, versionId: world.base.versionId },
    ...briefingOverrides,
  });
  assert.equal(briefing.ok, true, `briefing failed: ${briefing.reason} ${briefing.field}`);
  return { briefing, context };
}

function cityInputForFleet(world, options = {}) {
  const rideTaxis = options.rideTaxis ?? world.taxis.slice(0, 3);
  const rides = options.rides ?? rideTaxis.map((taxi, index) => ({
    rideId: `ride:fleet:${index + 1}`,
    taxiId: taxi.vehicleId,
    state: 'COMPLETED',
    reason: null,
    totalCostSeconds: 120 + index * 20,
    ...world.context,
    tick: 1200 + index,
  }));
  const vehicles = options.vehicles ?? world.vehicles;
  const versions = options.versions ?? [baseCityFact(world)];
  return buildCityInput(world, {
    vehicles,
    versions,
    rides,
    visibleVehicleIds: [world.taxis[0].vehicleId],
    profileVersionId: world.base.versionId,
    activation: {
      profileId: PROFILE_ID,
      versionId: world.base.versionId,
      appliedTick: 1000,
      vehiclesUpdated: vehicles.length,
      ...world.context,
    },
  });
}

function comfortSegment(rideId, startTick, speeds) {
  const samples = speeds.map((speedMps, index) => ({
    tick: startTick + index * 120,
    speedMps,
  }));
  return {
    segmentId: `segment:${rideId}`,
    rideId,
    ridePhase: 'TO_DROPOFF',
    controlMode: 'AUTO',
    learningEligible: false,
    startTick,
    endTick: samples[samples.length - 1].tick,
    samples,
  };
}

const SMOOTH_SPEEDS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const HARSH_SPEEDS = [0, 3, 6, 9, 12, 15, 18, 21, 24];

function comfortInputForRides(rideIds, speeds = SMOOTH_SPEEDS) {
  return {
    segments: rideIds.map((rideId, index) => comfortSegment(rideId, 2000 + index * 4000, speeds)),
  };
}

function servedRequests(world, count, overrides = {}) {
  return Array.from({ length: count }, (_, index) => ({
    requestId: `request:fleet:${index + 1}`,
    rideId: `ride:fleet:${index + 1}`,
    taxiId: world.taxis[index % world.taxis.length].vehicleId,
    status: 'SERVED',
    spawnTick: 1100 + index * 10,
    responseTicks: 500,
    late: false,
    totalCostSeconds: 100 + index * 25,
    ...(overrides[index] ?? {}),
  }));
}

function validCollisionEnvelope(world, eventId, tick, vehicleId, overrides = {}) {
  return {
    version: 1,
    eventId,
    type: 'COLLISION',
    tick,
    sessionId: world.context.sessionId,
    worldEpoch: world.context.worldEpoch,
    learningEpoch: world.context.learningEpoch,
    entities: [vehicleId],
    payload: { vehicleId },
    ...overrides,
  };
}

test('fleet objective contract: schema, 120 Hz window, difficulty targets, thresholds and closed vocabularies', () => {
  assert.equal(FLEET_OBJECTIVE_SCHEMA, 'fleet-objective-v1');
  assert.equal(FLEET_OBJECTIVE_MISSION_ID, 'campaign-8-fleet-challenge');
  assert.equal(FLEET_MISSION_ID, FLEET_OBJECTIVE_MISSION_ID);
  assert.equal(FLEET_OBJECTIVE_ID, 'fleet-clean-dropoffs');
  assert.equal(FLEET_OBJECTIVE_LIMITS.taxis, 70);
  assert.equal(FLEET_OBJECTIVE_LIMITS.requests, 1024);
  assert.equal(FLEET_OBJECTIVE_LIMITS.rides, 1024);
  assert.equal(FLEET_OBJECTIVE_LIMITS.incidents, 1024);
  assert.equal(FLEET_OBJECTIVE_LIMITS.comfortRides, 64);
  assert.equal(FLEET_OBJECTIVE_LIMITS.windowTicks, 10368000);
  assert.equal(FLEET_OBJECTIVE_DEFAULT_WINDOW_TICKS, 43200);
  assert.equal(FLEET_OBJECTIVE_MAX_WINDOW_TICKS, 10368000);
  assert.deepEqual(MISSION_DIFFICULTY_TARGETS, { EASY: 2, NORMAL: 3, HARD: 4 });
  assert.equal(missionTargetFor('EASY'), 2);
  assert.equal(missionTargetFor('NORMAL'), 3);
  assert.equal(missionTargetFor('HARD'), 4);
  assert.throws(() => missionTargetFor('EXTREME'), RangeError);
  assert.deepEqual(FLEET_SERVICE_TARGETS, { minimumServedFraction: 1, maximumLateRides: 0 });
  assert.equal(FLEET_COMFORT_TARGETS.minimumRides, 1);
  assert.equal(FLEET_COMFORT_TARGETS.maximumFailedRides, 0);
  assert.equal(FLEET_COMFORT_TARGETS.passengerRequired, true);
  assert.equal(FLEET_COMFORT_THRESHOLDS.comfortDecelerationMps2, 2);
  assert.equal(FLEET_COMFORT_THRESHOLDS.accelerationJerkMps3, 2);
  assert.equal(FLEET_COMFORT_THRESHOLDS.maxAccelerationMps2, 2);
  assert.equal(FLEET_COMFORT_THRESHOLDS.maxJerkMps3, 2);
  assert.deepEqual(FLEET_FIDELITY_TARGETS, { minimumMatchedFraction: 1, requiredVerdict: 'EXACT' });
  assert.equal(ALL_DIMENSIONS_WITHIN_BUDGET, 'ALL_DIMENSIONS_WITHIN_BUDGET');
  assert.equal(FLEET_COMPOSITE_RULE.id, 'ALL_DIMENSIONS_WITHIN_BUDGET');
  assert.deepEqual([...FLEET_COMPOSITE_RULE.verdicts], ['SUCCESS', 'FAILURE', 'INCOMPLETE']);
  assert.equal(fleetCompositeRule.id, ALL_DIMENSIONS_WITHIN_BUDGET);
  assert.deepEqual([...FLEET_COMPOSITE_RULE.verdicts], ['SUCCESS', 'FAILURE', 'INCOMPLETE']);
  assert.deepEqual([...FLEET_SERVICE_VERDICTS], ['MET', 'BELOW_TARGET']);
  assert.deepEqual([...FLEET_COMFORT_VERDICTS], ['PASSED', 'FAILED', 'NOT_EVALUATED']);
  assert.deepEqual([...FLEET_FIDELITY_VERDICTS], ['MET', 'BELOW_TARGET']);
  assert.deepEqual([...FLEET_REQUEST_STATUSES], ['SERVED', 'FAILED', 'CANCELLED', 'PENDING']);
  assert.deepEqual([...FLEET_OBJECTIVE_REASONS], [
    'SERVICE_BELOW_TARGET', 'COMFORT_FAILED', 'COMFORT_NOT_EVALUATED',
    'FIDELITY_BELOW_TARGET', 'INCIDENT_BUDGET_EXCEEDED', 'WINDOW_INCOMPLETE',
  ]);
  assert.deepEqual([...FLEET_OBJECTIVE_OUTCOMES], ['PROGRESS', 'NO_PROGRESS']);
  assert.deepEqual(fleetServiceVerdicts, FLEET_SERVICE_VERDICTS);
  assert.deepEqual(fleetComfortVerdicts, FLEET_COMFORT_VERDICTS);
  assert.deepEqual(fleetFidelityVerdicts, FLEET_FIDELITY_VERDICTS);
  assert.deepEqual(fleetRequestStatuses, FLEET_REQUEST_STATUSES);
  assert.deepEqual(fleetMissionReasons, FLEET_OBJECTIVE_REASONS);
  assert.deepEqual(fleetMissionOutcomes, FLEET_OBJECTIVE_OUTCOMES);
  assert.deepEqual([...fleetDimensionIds], ['SERVICE', 'COMFORT', 'FIDELITY', 'INCIDENTS', 'WINDOW']);
  assert.equal(fleetChallengeBriefing, createFleetChallengeBriefing);
  assert.equal(FLEET_OBJECTIVE_REFUSAL_REASONS.RESULT_FIELD_NOT_ALLOWED, 'RESULT_FIELD_NOT_ALLOWED');
});

test('fleet briefing is immutable pre-start conditions and rejects every result field', () => {
  const world = createFixtureWorld();
  const input = {
    context: world.context,
    difficulty: 'NORMAL',
    startTick: 1000,
    windowTicks: 43200,
    incidentBudget: 0,
    profile: { profileId: PROFILE_ID, versionId: world.base.versionId },
  };
  const snapshot = canonicalClone(input);
  const briefing = createFleetChallengeBriefing(input);
  assertCanonicalEqual(input, snapshot);
  assertFrozen(briefing);
  assertReadOnly(briefing);
  assert.equal(briefing.ok, true);
  assert.equal(briefing.schema, FLEET_OBJECTIVE_SCHEMA);
  assert.equal(briefing.status, 'BEFORE_START');
  assert.equal(briefing.missionId, FLEET_OBJECTIVE_MISSION_ID);
  assert.equal(briefing.difficulty, 'NORMAL');
  assert.deepEqual(briefing.profile, { profileId: PROFILE_ID, versionId: world.base.versionId });
  assert.deepEqual(briefing.context, world.context);
  assert.deepEqual(briefing.evaluationWindow, {
    startTick: 1000,
    endTick: 1000 + 43200,
    durationTicks: 43200,
    bounds: 'INCLUSIVE',
  });
  assert.equal(briefing.durationTicks, 43200);
  assert.equal(briefing.windowTicks, 43200);
  assert.deepEqual(briefing.serviceTargets, {
    minimumServedRides: 3,
    minimumServedFraction: 1,
    maximumLateRides: 0,
  });
  assert.equal(briefing.comfortTargets.minimumRides, 1);
  assert.equal(briefing.comfortTargets.maximumFailedRides, 0);
  assert.equal(briefing.comfortTargets.thresholds.comfortDecelerationMps2, 2);
  assert.equal(briefing.comfortTargets.thresholds.accelerationJerkMps3, 2);
  assert.deepEqual(briefing.fidelityTargets, { minimumMatchedFraction: 1, requiredVerdict: 'EXACT' });
  assert.equal(briefing.incidentBudget, 0);
  assert.equal(briefing.compositeRule.id, ALL_DIMENSIONS_WITHIN_BUDGET);
  assert.equal(briefing.conditions.length, 4);
  assert.deepEqual(
    briefing.conditions.map((row) => row.dimension),
    ['SERVICE', 'COMFORT', 'FIDELITY', 'INCIDENTS'],
  );
  assert.equal(briefing.conditions.every((row) => row.statement.length > 0 && row.target.length > 0), true);
  assert.deepEqual(briefing.evaluated, { rides: 0, incidents: 0 });
  assert.match(briefing.briefingDigest, /^[0-9a-f]{16}$/);

  // Difficulty targets are the stage thresholds 2 / 3 / 4.
  for (const [difficulty, target] of [['EASY', 2], ['NORMAL', 3], ['HARD', 4]]) {
    const variant = createFleetChallengeBriefing({ ...input, difficulty });
    assert.equal(variant.ok, true);
    assert.equal(variant.serviceTargets.minimumServedRides, target);
  }

  // A real mission definition supplies version/title/window/budget.
  const definition = makeMissionDefinition();
  const fromDefinition = createFleetChallengeBriefing({
    context: world.context,
    difficulty: 'HARD',
    startTick: 5,
    profile: { profileId: PROFILE_ID, versionId: world.base.versionId },
    definition,
  });
  assert.equal(fromDefinition.ok, true);
  assert.equal(fromDefinition.definitionVersion, 1);
  assert.equal(fromDefinition.titleKey, 'mission.campaign.fleet-challenge');
  assert.equal(fromDefinition.serviceTargets.minimumServedRides, 4);
  assert.equal(fromDefinition.evaluationWindow.startTick, 5);

  // Any outcome/result field is refused before start.
  for (const field of ['rides', 'requests', 'incidents', 'comfort', 'fidelity', 'evaluated', 'verdict', 'window', 'failingDimensions']) {
    const refused = createFleetChallengeBriefing({ ...input, [field]: [] });
    assert.equal(refused.ok, false, field);
    assert.equal(refused.reason, FLEET_OBJECTIVE_REFUSAL_REASONS.RESULT_FIELD_NOT_ALLOWED, field);
    assert.equal(refused.status, 'REJECTED');
    assertReadOnly(refused);
  }
  for (const field of ['score', 'hudScore', 'styleScore', 'styleFidelity']) {
    assert.equal(
      createFleetChallengeBriefing({ ...input, [field]: 5 }).reason,
      FLEET_OBJECTIVE_REFUSAL_REASONS.STYLE_SCORE_INPUT_REJECTED,
      field,
    );
  }
  for (const field of ['camera', 'hud', 'renderer']) {
    assert.equal(
      createFleetChallengeBriefing({ ...input, [field]: {} }).reason,
      FLEET_OBJECTIVE_REFUSAL_REASONS.PRESENTATION_INPUT_REJECTED,
      field,
    );
  }
  assert.equal(createFleetChallengeBriefing({ ...input, status: 'SUCCESS' }).reason, FLEET_OBJECTIVE_REFUSAL_REASONS.RESULT_FIELD_NOT_ALLOWED);
  assert.equal(createFleetChallengeBriefing({ ...input, status: 'BEFORE_START' }).ok, true);
  assert.equal(createFleetChallengeBriefing({ ...input, difficulty: 'IMPOSSIBLE' }).reason, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_DIFFICULTY);
  assert.equal(createFleetChallengeBriefing({ ...input, startTick: -1 }).reason, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_TICK);
  assert.equal(createFleetChallengeBriefing({ ...input, windowTicks: 0 }).reason, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_WINDOW);
  assert.equal(
    createFleetChallengeBriefing({ ...input, windowTicks: FLEET_OBJECTIVE_LIMITS.windowTicks + 1 }).reason,
    FLEET_OBJECTIVE_REFUSAL_REASONS.WINDOW_LIMIT,
  );
  assert.equal(createFleetChallengeBriefing({ ...input, incidentBudget: -1 }).reason, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_INCIDENT_BUDGET);
  assert.equal(createFleetChallengeBriefing({ ...input, profile: { profileId: PROFILE_ID } }).reason, FLEET_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD);
  // Unknown/style/presentation fields and foreign definitions fail closed.
  assert.equal(createFleetChallengeBriefing({ ...input, camera: {} }).reason, FLEET_OBJECTIVE_REFUSAL_REASONS.PRESENTATION_INPUT_REJECTED);
  assert.equal(createFleetChallengeBriefing({ ...input, styleScore: 1 }).reason, FLEET_OBJECTIVE_REFUSAL_REASONS.STYLE_SCORE_INPUT_REJECTED);
  assert.equal(createFleetChallengeBriefing({ ...input, unexpected: 1 }).reason, FLEET_OBJECTIVE_REFUSAL_REASONS.UNKNOWN_FIELD);
  const foreignDefinition = makeMissionDefinition({ missionId: 'campaign-9-foreign' });
  assert.equal(
    createFleetChallengeBriefing({ ...input, definition: foreignDefinition }).reason,
    FLEET_OBJECTIVE_REFUSAL_REASONS.FOREIGN_MISSION_DEFINITION,
  );
  assert.equal(
    createFleetChallengeBriefing({ ...input, definition: { bad: true } }).reason,
    FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_DEFINITION,
  );
});

test('fleet challenge succeeds only with complete window, service, comfort, exact fidelity and incident budget', () => {
  const world = createFixtureWorld();
  const { briefing, context } = createFleetFixture(world);
  const city = evaluateCityObjective(cityInputForFleet(world));
  assert.equal(city.ok, true);
  const requests = servedRequests(world, 3);
  const rideIds = requests.map((row) => row.rideId);
  const input = {
    briefing,
    context,
    attempt: 1,
    endedAtTick: 1400,
    fleet: { taxis: world.taxis.map((taxi) => taxi.vehicleId) },
    requests,
    comfort: comfortInputForRides(rideIds),
    incidents: [],
    city,
  };
  const snapshot = canonicalClone(input);
  const beforeStore = world.store.listVersions(PROFILE_ID).length;
  const result = evaluateFleetChallenge(input);
  assertFrozen(result);
  assertReadOnly(result);
  assertCanonicalEqual(input, snapshot, 'fleet evaluator must not mutate input');
  assert.equal(result.ok, true);
  assert.equal(result.schema, FLEET_OBJECTIVE_SCHEMA);
  assert.equal(result.state, 'SUCCESS');
  assert.equal(result.verdict, 'SUCCESS');
  assert.equal(result.missionId, FLEET_OBJECTIVE_MISSION_ID);
  assert.equal(result.attempt, 1);
  assert.equal(result.instanceId.length > 0, true);
  assert.equal(result.difficulty, 'NORMAL');
  assert.deepEqual(result.profile, briefing.profile);
  assert.deepEqual(result.context, context);
  assert.deepEqual(result.briefing, briefing);
  assert.equal(result.briefingDigest, briefing.briefingDigest);
  assert.deepEqual(result.evaluated, { rides: 3, incidents: 0 });
  assert.equal(result.evaluationWindow.startTick, 1000);
  assert.equal(result.evaluationWindow.endTick, 1000 + 43200);
  assert.equal(result.evaluationWindow.durationTicks, 43200);
  assert.equal(result.evaluationWindow.endedAtTick, 1400);
  assert.equal(result.evaluationWindow.complete, true);

  assert.equal(result.service.verdict, 'MET');
  assert.equal(result.service.pass, true);
  assert.equal(result.service.requests, 3);
  assert.equal(result.service.served, 3);
  assert.equal(result.service.failed, 0);
  assert.equal(result.service.cancelled, 0);
  assert.equal(result.service.pending, 0);
  assert.equal(result.service.late, 0);
  assert.equal(result.service.servedFraction, 1);
  assert.equal(result.service.targets.minimumServedRides, 3);
  assert.equal(result.service.rows.length, 3);
  assert.equal(result.service.rows.every((row) => row.status === 'SERVED' && row.late === false), true);
  assert.equal(result.service.declaredTaxis.length, 20);
  assert.equal(result.service.taxisWithRequests, 3);
  assert.equal(result.service.plannedSeconds, 375);
  assert.equal(result.service.deliveredSeconds, 375);
  assert.equal(result.service.missedSeconds, 0);

  assert.equal(result.comfort.verdict, 'PASSED');
  assert.equal(result.comfort.pass, true);
  assert.equal(result.comfort.rides, 3);
  assert.equal(result.comfort.passed, 3);
  assert.equal(result.comfort.failed, 0);
  assert.equal(result.comfort.results.length, 3);
  assert.equal(result.comfort.targets.thresholds.comfortDecelerationMps2, 2);
  assert.equal(result.comfort.targets.thresholds.accelerationJerkMps3, 2);
  assert.equal(result.comfort.results.every((row) => row.status === 'PASSED' && row.passengerAboard === true), true);
  assert.equal(result.comfort.results.every((row) => row.peakAccelerationMps2 <= 1 && row.peakJerkMps3 === 0), true);
  assert.equal(result.comfort.styleScoreUsed, false);

  assert.equal(result.fidelity.verdict, 'MET');
  assert.equal(result.fidelity.pass, true);
  assert.equal(result.fidelity.cityVerdict, 'EXACT');
  assert.equal(result.fidelity.matchedFraction, 1);
  assert.equal(result.fidelity.evaluatedVehicles, 40);
  assert.equal(result.fidelity.totalCells, 40 * 24);

  assert.equal(result.incidents.limit, 0);
  assert.equal(result.incidents.used, 0);
  assert.equal(result.incidents.remaining, 0);
  assert.equal(result.incidents.withinBudget, true);
  assert.equal(result.incidents.verdict, 'WITHIN_BUDGET');
  assert.equal(result.incidents.duplicates, 0);

  assert.equal(result.composite.verdict, 'SUCCESS');
  assert.equal(result.composite.ruleId, ALL_DIMENSIONS_WITHIN_BUDGET);
  assert.equal(result.composite.windowComplete, true);
  assert.deepEqual(result.composite.failingDimensions, []);
  assert.deepEqual(result.composite.dimensions, { SERVICE: true, COMFORT: true, FIDELITY: true, INCIDENTS: true });
  assert.deepEqual(result.reasons, []);
  assert.equal(result.outcome, 'PROGRESS');
  assert.equal(result.gate, 'PROGRESS');
  assert.equal(result.gateReason, null);
  assert.equal(result.observationLinks.filter((link) => link.type === MISSION_OBSERVATION_EVENT_TYPES.DROPOFF).length, 3);
  assert.equal(result.observationLinks.filter((link) => link.type === MISSION_OBSERVATION_EVENT_TYPES.COMFORT_SAMPLE).length, 3);
  assert.equal(world.store.listVersions(PROFILE_ID).length, beforeStore);

  const gate = fleetMissionGate(result);
  assert.equal(gate.gate, 'PROGRESS');
  assert.equal(gate.reason, null);
  assert.equal(gate.completed, true);
  assert.equal(gate.satisfied, true);
  assert.equal(gate.outcome, 'PROGRESS');
  assert.equal(gate.verdict, 'SUCCESS');
  assert.deepEqual(gate.reasons, []);
  assert.deepEqual(gate.failingDimensions, []);
  assert.deepEqual(gate.dimensions, {
    SERVICE: 'MET',
    COMFORT: 'PASSED',
    FIDELITY: 'MET',
    INCIDENTS: 'WITHIN_BUDGET',
    WINDOW: 'COMPLETE',
  });

  // Comfort input also accepts an array of per-ride comfort inputs with identical result.
  const perRideComfort = rideIds.map((rideId, index) => ({
    segments: [comfortSegment(rideId, 2000 + index * 4000, SMOOTH_SPEEDS)],
  }));
  const arrayResult = evaluateFleetChallenge({ ...mutable(input), comfort: perRideComfort });
  assert.equal(arrayResult.ok, true);
  assert.equal(arrayResult.comfort.verdict, 'PASSED');
  assert.equal(arrayResult.comfort.rides, 3);

  // Determinism for identical facts.
  assertDeterministic(() => evaluateFleetChallenge(mutable(input)), (a, b) => {
    assertCanonicalEqual(a, b);
  });

  // EASY difficulty needs 2 served rides; HARD needs 4 and fails with 3.
  const easyBriefing = createFleetChallengeBriefing({
    context,
    difficulty: 'EASY',
    startTick: 1000,
    incidentBudget: 0,
    profile: { profileId: PROFILE_ID, versionId: world.base.versionId },
  });
  const easy = evaluateFleetChallenge({
    ...mutable(input),
    briefing: easyBriefing,
    requests: servedRequests(world, 2),
    comfort: comfortInputForRides(['ride:fleet:1', 'ride:fleet:2']),
    incidents: [],
    city: mutable(city),
  });
  assert.equal(easy.ok, true);
  assert.equal(easy.service.targets.minimumServedRides, 2);
  assert.equal(easy.service.verdict, 'MET');
  assert.equal(easy.state, 'SUCCESS');

  const hardBriefing = createFleetChallengeBriefing({
    context,
    difficulty: 'HARD',
    startTick: 1000,
    incidentBudget: 0,
    profile: { profileId: PROFILE_ID, versionId: world.base.versionId },
  });
  const hard = evaluateFleetChallenge({
    ...mutable(input),
    briefing: hardBriefing,
    requests: servedRequests(world, 3),
    comfort: comfortInputForRides(rideIds),
    incidents: [],
    city: mutable(city),
  });
  assert.equal(hard.ok, true);
  assert.equal(hard.service.targets.minimumServedRides, 4);
  assert.equal(hard.service.verdict, 'BELOW_TARGET');
  assert.equal(hard.state, 'FAILURE');
});

test('fleet challenge reports failing dimensions without compensation and refuses success without observation', () => {
  const world = createFixtureWorld();
  const { briefing, context } = createFleetFixture(world);
  const city = evaluateCityObjective(cityInputForFleet(world));
  const taxiIds = world.taxis.map((taxi) => taxi.vehicleId);
  const baseInput = {
    briefing,
    context,
    attempt: 1,
    endedAtTick: 1400,
    fleet: { taxis: taxiIds },
    requests: servedRequests(world, 3),
    comfort: comfortInputForRides(['ride:fleet:1', 'ride:fleet:2', 'ride:fleet:3']),
    incidents: [],
    city,
  };

  // Failed ride or late ride breaks service without hiding other passing dimensions.
  const failedInput = mutable(baseInput);
  failedInput.requests[0].status = 'FAILED';
  failedInput.requests[0].responseTicks = 300;
  const failed = evaluateFleetChallenge(failedInput);
  assert.equal(failed.ok, true);
  assert.equal(failed.service.verdict, 'BELOW_TARGET');
  assert.equal(failed.service.failed, 1);
  assert.equal(failed.service.served, 2);
  assert.equal(failed.service.servedFraction, 2 / 3);
  assert.equal(failed.comfort.verdict, 'PASSED');
  assert.equal(failed.fidelity.verdict, 'MET');
  assert.equal(failed.composite.verdict, 'FAILURE');
  assert.deepEqual(failed.composite.failingDimensions, ['SERVICE']);
  assert.deepEqual(failed.reasons, ['SERVICE_BELOW_TARGET']);
  assert.equal(failed.outcome, 'NO_PROGRESS');
  assert.equal(fleetMissionGate(failed).satisfied, false);

  const lateInput = mutable(baseInput);
  lateInput.requests[1].late = true;
  const late = evaluateFleetChallenge(lateInput);
  assert.equal(late.ok, true);
  assert.equal(late.service.late, 1);
  assert.equal(late.service.verdict, 'BELOW_TARGET');
  assert.deepEqual(late.reasons, ['SERVICE_BELOW_TARGET']);

  // Comfort failure alone fails the run; service and fidelity remain visible.
  const harshInput = mutable(baseInput);
  harshInput.comfort = comfortInputForRides(['ride:fleet:1', 'ride:fleet:2', 'ride:fleet:3'], HARSH_SPEEDS);
  const harsh = evaluateFleetChallenge(harshInput);
  assert.equal(harsh.ok, true);
  assert.equal(harsh.comfort.verdict, 'FAILED');
  assert.equal(harsh.comfort.failed, 3);
  assert.equal(harsh.comfort.results[0].status, 'FAILED');
  assert.equal(harsh.service.verdict, 'MET');
  assert.equal(harsh.fidelity.verdict, 'MET');
  assert.equal(harsh.composite.verdict, 'FAILURE');
  assert.deepEqual(harsh.composite.failingDimensions, ['COMFORT']);
  assert.deepEqual(harsh.reasons, ['COMFORT_FAILED']);
  assert.equal(harsh.outcome, 'NO_PROGRESS');

  // No comfort input => NOT_EVALUATED cannot succeed.
  const noComfortInput = mutable(baseInput);
  delete noComfortInput.comfort;
  const noComfort = evaluateFleetChallenge(noComfortInput);
  assert.equal(noComfort.ok, true);
  assert.equal(noComfort.comfort.verdict, 'NOT_EVALUATED');
  assert.equal(noComfort.comfort.pass, false);
  assert.equal(noComfort.composite.verdict, 'FAILURE');
  assert.deepEqual(noComfort.reasons, ['COMFORT_NOT_EVALUATED']);
  assert.equal(fleetMissionGate(noComfort).satisfied, false);

  // PARTIAL city fidelity is a valid result that fails the FIDELITY dimension.
  const partialVehicles = world.vehicles.map((vehicle, index) => ({
    ...vehicle,
    appliedProfileVersion: index >= 34 ? world.stale.versionId : world.base.versionId,
  }));
  const partialCity = evaluateCityObjective(cityInputForFleet(world, {
    vehicles: partialVehicles,
    versions: [baseCityFact(world), staleCityFact(world)],
  }));
  assert.equal(partialCity.ok, true);
  assert.equal(partialCity.fidelity.verdict, 'PARTIAL');
  const partial = evaluateFleetChallenge({ ...mutable(baseInput), city: mutable(partialCity) });
  assert.equal(partial.ok, true);
  assert.equal(partial.fidelity.verdict, 'BELOW_TARGET');
  assert.equal(partial.fidelity.cityVerdict, 'PARTIAL');
  assert.equal(partial.service.verdict, 'MET');
  assert.equal(partial.comfort.verdict, 'PASSED');
  assert.equal(partial.composite.verdict, 'FAILURE');
  assert.deepEqual(partial.composite.failingDimensions, ['FIDELITY']);
  assert.deepEqual(partial.reasons, ['FIDELITY_BELOW_TARGET']);
  assert.equal(partial.outcome, 'NO_PROGRESS');

  // Incident budget failure alone fails the run; duplicates are reported separately.
  const withIncident = evaluateFleetChallenge({
    ...mutable(baseInput),
    incidents: [validCollisionEnvelope(world, 'collision:331:1', 1200, world.taxis[0].vehicleId)],
  });
  assert.equal(withIncident.ok, true);
  assert.equal(withIncident.incidents.limit, 0);
  assert.equal(withIncident.incidents.used, 1);
  assert.equal(withIncident.incidents.remaining, -1);
  assert.equal(withIncident.incidents.withinBudget, false);
  assert.equal(withIncident.incidents.verdict, 'EXCEEDED');
  assert.equal(withIncident.service.verdict, 'MET');
  assert.equal(withIncident.comfort.verdict, 'PASSED');
  assert.equal(withIncident.fidelity.verdict, 'MET');
  assert.equal(withIncident.composite.verdict, 'FAILURE');
  assert.deepEqual(withIncident.composite.failingDimensions, ['INCIDENTS']);
  assert.deepEqual(withIncident.reasons, ['INCIDENT_BUDGET_EXCEEDED']);

  const duplicated = evaluateFleetChallenge({
    ...mutable(baseInput),
    incidents: [
      validCollisionEnvelope(world, 'collision:331:1', 1200, world.taxis[0].vehicleId),
      validCollisionEnvelope(world, 'collision:331:1', 1200, world.taxis[0].vehicleId),
    ],
  });
  assert.equal(duplicated.ok, true);
  assert.equal(duplicated.incidents.used, 1);
  assert.equal(duplicated.incidents.duplicates, 1);

  // Pending request before the window ends => INCOMPLETE, never success.
  const incompleteInput = mutable(baseInput);
  incompleteInput.endedAtTick = 1200;
  incompleteInput.requests = [
    ...servedRequests(world, 3).map((row) => ({ ...row, spawnTick: 1010 })),
    {
      requestId: 'request:fleet:pending',
      rideId: null,
      taxiId: null,
      status: 'PENDING',
      spawnTick: 1050,
      responseTicks: null,
      late: false,
    },
  ];
  const incomplete = evaluateFleetChallenge(incompleteInput);
  assert.equal(incomplete.ok, true);
  assert.equal(incomplete.evaluationWindow.complete, false);
  assert.equal(incomplete.service.pending, 1);
  assert.equal(incomplete.composite.verdict, 'INCOMPLETE');
  assert.equal(incomplete.state, 'INCOMPLETE');
  assert.ok(incomplete.composite.failingDimensions.includes('WINDOW'));
  assert.ok(incomplete.composite.failingDimensions.includes('SERVICE'));
  assert.ok(incomplete.reasons.includes('WINDOW_INCOMPLETE'));
  assert.ok(incomplete.reasons.includes('SERVICE_BELOW_TARGET'));
  assert.equal(incomplete.outcome, 'NO_PROGRESS');
  assert.equal(fleetMissionGate(incomplete).satisfied, false);
  assert.equal(fleetMissionGate(incomplete).dimensions.WINDOW, 'INCOMPLETE');
});

test('fleet challenge refuses incompatible briefing, epoch/profile evidence, undeclared actors and foreign windows', () => {
  const world = createFixtureWorld();
  const { briefing, context } = createFleetFixture(world);
  const city = evaluateCityObjective(cityInputForFleet(world));
  const taxiIds = world.taxis.map((taxi) => taxi.vehicleId);
  const baseInput = {
    briefing,
    context,
    attempt: 1,
    endedAtTick: 1400,
    fleet: { taxis: taxiIds },
    requests: servedRequests(world, 3),
    comfort: comfortInputForRides(['ride:fleet:1', 'ride:fleet:2', 'ride:fleet:3']),
    incidents: [],
    city,
  };
  const expectReason = (input, reason) => {
    const result = evaluateFleetChallenge(input);
    assert.equal(result.ok, false, `expected refusal ${reason}, got state ${result.state}`);
    assert.equal(result.reason, reason);
    assertReadOnly(result);
    assert.equal(result.gate, 'NO_PROGRESS');
    assertFrozen(result);
  };

  // Briefing digest tamper and wrong briefing identity.
  const tamperedBriefing = mutable(briefing);
  tamperedBriefing.incidentBudget = 5;
  expectReason({ ...mutable(baseInput), briefing: tamperedBriefing }, FLEET_OBJECTIVE_REFUSAL_REASONS.BRIEFING_DIGEST_MISMATCH);
  expectReason({ ...mutable(baseInput), briefingDigest: '0000000000000000' }, FLEET_OBJECTIVE_REFUSAL_REASONS.BRIEFING_DIGEST_MISMATCH);
  expectReason({ ...mutable(baseInput), briefing: { status: 'BEFORE_START' } }, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_BRIEFING);
  expectReason({ ...mutable(baseInput), briefing: null }, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_BRIEFING);

  // Epoch reset / session change invalidates evaluation facts and city fidelity evidence.
  const oldSession = mutable(baseInput);
  oldSession.context.sessionId = 'session:old';
  expectReason(oldSession, FLEET_OBJECTIVE_REFUSAL_REASONS.INCOMPATIBLE_SESSION);
  const oldEpoch = mutable(baseInput);
  oldEpoch.context.worldEpoch = 2;
  expectReason(oldEpoch, FLEET_OBJECTIVE_REFUSAL_REASONS.INCOMPATIBLE_EPOCH);
  const oldLearningEpoch = mutable(baseInput);
  oldLearningEpoch.context.learningEpoch = 0;
  expectReason(oldLearningEpoch, FLEET_OBJECTIVE_REFUSAL_REASONS.INCOMPATIBLE_EPOCH);

  const foreignCityProfile = mutable(baseInput);
  foreignCityProfile.city.profileId = 'profile:foreign';
  expectReason(foreignCityProfile, FLEET_OBJECTIVE_REFUSAL_REASONS.FIDELITY_PROFILE_MISMATCH);
  const foreignCityVersion = mutable(baseInput);
  foreignCityVersion.city.profileVersionId = 'v-other';
  expectReason(foreignCityVersion, FLEET_OBJECTIVE_REFUSAL_REASONS.FIDELITY_VERSION_MISMATCH);
  const foreignCityContext = mutable(baseInput);
  foreignCityContext.city.context.worldEpoch = 2;
  expectReason(foreignCityContext, FLEET_OBJECTIVE_REFUSAL_REASONS.FIDELITY_CONTEXT_MISMATCH);
  const incompleteCityCoverage = mutable(baseInput);
  incompleteCityCoverage.city.coverage.complete = false;
  expectReason(incompleteCityCoverage, FLEET_OBJECTIVE_REFUSAL_REASONS.FIDELITY_COVERAGE_INCOMPLETE);
  const missingCityFleetTaxi = mutable(baseInput);
  const taxiVehicleIndex = missingCityFleetTaxi.city.vehicles.findIndex((row) => row.driverKind === 'TAXI');
  assert.notEqual(taxiVehicleIndex, -1);
  missingCityFleetTaxi.city.vehicles[taxiVehicleIndex].vehicleId = 'taxi:not-declared';
  expectReason(missingCityFleetTaxi, FLEET_OBJECTIVE_REFUSAL_REASONS.FIDELITY_FLEET_MISMATCH);
  expectReason({ ...mutable(baseInput), city: null }, FLEET_OBJECTIVE_REFUSAL_REASONS.FIDELITY_RESULT_REQUIRED);
  expectReason({ ...mutable(baseInput), city: { schema: CITY_OBJECTIVE_SCHEMA, ok: true } }, FLEET_OBJECTIVE_REFUSAL_REASONS.FIDELITY_PROFILE_MISMATCH);

  // Window and fleet boundaries.
  expectReason({ ...mutable(baseInput), endedAtTick: 999 }, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_END_TICK);
  expectReason({ ...mutable(baseInput), endedAtTick: 1000 + 43200 + 1 }, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_END_TICK);
  expectReason({ ...mutable(baseInput), attempt: 9 }, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_ATTEMPT);
  expectReason({ ...mutable(baseInput), attempt: 0 }, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_ATTEMPT);
  expectReason({ ...mutable(baseInput), fleet: { taxis: [] } }, FLEET_OBJECTIVE_REFUSAL_REASONS.FLEET_LIMIT);
  expectReason({ ...mutable(baseInput), fleet: { taxis: ['a', 'a'] } }, FLEET_OBJECTIVE_REFUSAL_REASONS.DUPLICATE_TAXI_ID);
  expectReason({ ...mutable(baseInput), fleet: { taxis: [''] } }, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_TAXI_ID);
  assert.equal(createFleetChallengeBriefing({
    context,
    difficulty: 'NORMAL',
    startTick: 0,
    profile: { profileId: PROFILE_ID, versionId: world.base.versionId },
    incidentBudget: 0,
    windowTicks: FLEET_OBJECTIVE_MAX_WINDOW_TICKS,
  }).ok, true);

  // Requests: outside window, undeclared vehicle, duplicates, missing identity, limits.
  const requestLateWindow = mutable(baseInput);
  requestLateWindow.requests[0].spawnTick = 990;
  expectReason(requestLateWindow, FLEET_OBJECTIVE_REFUSAL_REASONS.REQUEST_OUTSIDE_WINDOW);
  const requestAfterEnded = mutable(baseInput);
  requestAfterEnded.requests[0].spawnTick = 1401;
  expectReason(requestAfterEnded, FLEET_OBJECTIVE_REFUSAL_REASONS.REQUEST_OUTSIDE_WINDOW);
  const requestFutureWindow = mutable(baseInput);
  requestFutureWindow.requests[0].spawnTick = 1000 + 43200 + 1;
  expectReason(requestFutureWindow, FLEET_OBJECTIVE_REFUSAL_REASONS.REQUEST_OUTSIDE_WINDOW);
  const undeclaredRequest = mutable(baseInput);
  undeclaredRequest.requests[0].taxiId = 'taxi:foreign';
  expectReason(undeclaredRequest, FLEET_OBJECTIVE_REFUSAL_REASONS.UNDECLARED_VEHICLE);
  const undeclaredPending = mutable(baseInput);
  undeclaredPending.requests = [
    ...undeclaredPending.requests,
    {
      requestId: 'request:pending:foreign', rideId: null, taxiId: 'taxi:foreign', status: 'PENDING',
      spawnTick: 1100, responseTicks: null, late: false,
    },
  ];
  expectReason(undeclaredPending, FLEET_OBJECTIVE_REFUSAL_REASONS.UNDECLARED_VEHICLE);
  const duplicateRequest = mutable(baseInput);
  duplicateRequest.requests[1].requestId = duplicateRequest.requests[0].requestId;
  expectReason(duplicateRequest, FLEET_OBJECTIVE_REFUSAL_REASONS.DUPLICATE_REQUEST_ID);
  const duplicateRide = mutable(baseInput);
  duplicateRide.requests[1].rideId = duplicateRide.requests[0].rideId;
  expectReason(duplicateRide, FLEET_OBJECTIVE_REFUSAL_REASONS.DUPLICATE_RIDE_ID);
  const invalidStatus = mutable(baseInput);
  invalidStatus.requests[0].status = 'DRIVING';
  expectReason(invalidStatus, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_REQUEST_STATUS);
  const missingRide = mutable(baseInput);
  missingRide.requests[0].rideId = null;
  expectReason(missingRide, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_REQUEST);
  const badResponse = mutable(baseInput);
  badResponse.requests[0].responseTicks = -1;
  expectReason(badResponse, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_RESPONSE_TICKS);
  const badLate = mutable(baseInput);
  badLate.requests[0].late = 'no';
  expectReason(badLate, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_REQUEST);
  const emptyRequests = mutable(baseInput);
  emptyRequests.requests = [];
  expectReason(emptyRequests, FLEET_OBJECTIVE_REFUSAL_REASONS.REQUEST_LIMIT);
  const tooManyRequests = mutable(baseInput);
  tooManyRequests.requests = Array.from({ length: FLEET_OBJECTIVE_LIMITS.requests + 1 }, (_, index) => ({
    ...servedRequests(world, 1)[0],
    requestId: `request:limit:${index}`,
    rideId: `ride:limit:${index}`,
  }));
  expectReason(tooManyRequests, FLEET_OBJECTIVE_REFUSAL_REASONS.REQUEST_LIMIT);

  // Comfort: foreign ride, duplicate ride, unknown input, style/threshold overrides.
  const unknownComfortRide = mutable(baseInput);
  unknownComfortRide.comfort = comfortInputForRides(['ride:foreign']);
  expectReason(unknownComfortRide, FLEET_OBJECTIVE_REFUSAL_REASONS.COMFORT_RIDE_UNKNOWN);
  const duplicateComfortRide = mutable(baseInput);
  duplicateComfortRide.comfort = [
    { segments: [comfortSegment('ride:fleet:1', 2000, SMOOTH_SPEEDS)] },
    { segments: [comfortSegment('ride:fleet:1', 8000, SMOOTH_SPEEDS)] },
  ];
  expectReason(duplicateComfortRide, FLEET_OBJECTIVE_REFUSAL_REASONS.DUPLICATE_COMFORT_RIDE);
  const badComfort = mutable(baseInput);
  badComfort.comfort = { segments: [{ bad: true }] };
  expectReason(badComfort, FLEET_OBJECTIVE_REFUSAL_REASONS.COMFORT_INPUT_INVALID);
  const comfortStyle = mutable(baseInput);
  comfortStyle.comfort = { ...comfortInputForRides(['ride:fleet:1']), styleScore: 4 };
  expectReason(comfortStyle, FLEET_OBJECTIVE_REFUSAL_REASONS.STYLE_SCORE_INPUT_REJECTED);
  const comfortThresholdOverride = mutable(baseInput);
  comfortThresholdOverride.comfort = {
    ...comfortInputForRides(['ride:fleet:1']),
    thresholds: { comfortDecelerationMps2: 3, accelerationJerkMps3: 2, source: 'PARAMETER_CATALOG_DEFAULT' },
  };
  expectReason(comfortThresholdOverride, FLEET_OBJECTIVE_REFUSAL_REASONS.COMFORT_INPUT_INVALID);
  const tooManyComfort = mutable(baseInput);
  tooManyComfort.comfort = Array.from({ length: FLEET_OBJECTIVE_LIMITS.comfortRides + 1 }, () => ({
    segments: [comfortSegment('ride:fleet:1', 2000, SMOOTH_SPEEDS)],
  }));
  expectReason(tooManyComfort, FLEET_OBJECTIVE_REFUSAL_REASONS.COMFORT_RIDE_LIMIT);

  // Incidents: outside window, undeclared vehicle, non-collision, conflict, epoch, limit.
  const incidentLate = mutable(baseInput);
  incidentLate.incidents = [validCollisionEnvelope(world, 'collision:late', 1401, taxiIds[0])];
  expectReason(incidentLate, FLEET_OBJECTIVE_REFUSAL_REASONS.INCIDENT_OUTSIDE_WINDOW);
  const incidentBefore = mutable(baseInput);
  incidentBefore.incidents = [validCollisionEnvelope(world, 'collision:before', 999, taxiIds[0])];
  expectReason(incidentBefore, FLEET_OBJECTIVE_REFUSAL_REASONS.INCIDENT_OUTSIDE_WINDOW);
  const incidentUndeclared = mutable(baseInput);
  incidentUndeclared.incidents = [validCollisionEnvelope(world, 'collision:foreign', 1200, 'taxi:foreign')];
  expectReason(incidentUndeclared, FLEET_OBJECTIVE_REFUSAL_REASONS.UNDECLARED_VEHICLE);
  const incidentWrongType = mutable(baseInput);
  incidentWrongType.incidents = [validCollisionEnvelope(world, 'drop:1', 1200, taxiIds[0], {
    type: 'DROPOFF',
    payload: { vehicleId: taxiIds[0], rideId: 'ride:fleet:1' },
  })];
  expectReason(incidentWrongType, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_INCIDENT);
  const incidentConflict = mutable(baseInput);
  incidentConflict.incidents = [
    validCollisionEnvelope(world, 'collision:conflict', 1200, taxiIds[0]),
    validCollisionEnvelope(world, 'collision:conflict', 1201, taxiIds[0]),
  ];
  expectReason(incidentConflict, FLEET_OBJECTIVE_REFUSAL_REASONS.INCIDENT_ID_CONFLICT);
  const incidentOldSession = mutable(baseInput);
  incidentOldSession.incidents = [validCollisionEnvelope(world, 'collision:old-session', 1200, taxiIds[0], { sessionId: 'session:old' })];
  expectReason(incidentOldSession, FLEET_OBJECTIVE_REFUSAL_REASONS.INCOMPATIBLE_SESSION);
  const incidentOldEpoch = mutable(baseInput);
  incidentOldEpoch.incidents = [validCollisionEnvelope(world, 'collision:old-epoch', 1200, taxiIds[0], { worldEpoch: 2 })];
  expectReason(incidentOldEpoch, FLEET_OBJECTIVE_REFUSAL_REASONS.INCOMPATIBLE_EPOCH);
  const incidentMalformed = mutable(baseInput);
  incidentMalformed.incidents = [{ eventId: 'bad', tick: 1200 }];
  expectReason(incidentMalformed, FLEET_OBJECTIVE_REFUSAL_REASONS.INVALID_INCIDENT);
  const tooManyIncidents = mutable(baseInput);
  tooManyIncidents.incidents = Array.from({ length: FLEET_OBJECTIVE_LIMITS.incidents + 1 }, (_, index) => ({
    eventId: `collision:${index}`, tick: 1200, vehicleId: taxiIds[0],
  }));
  expectReason(tooManyIncidents, FLEET_OBJECTIVE_REFUSAL_REASONS.INCIDENT_LIMIT);

  // Missing fields and forbidden style/HUD/camera inputs.
  expectReason({}, FLEET_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD);
  const missingContext = mutable(baseInput);
  delete missingContext.context;
  expectReason(missingContext, FLEET_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD);
  for (const field of ['styleScore', 'hudScore', 'score', 'rating', 'styleFidelity']) {
    expectReason({ ...mutable(baseInput), [field]: 5 }, FLEET_OBJECTIVE_REFUSAL_REASONS.STYLE_SCORE_INPUT_REJECTED);
  }
  for (const field of ['camera', 'hud', 'renderer', 'frame']) {
    expectReason({ ...mutable(baseInput), [field]: {} }, FLEET_OBJECTIVE_REFUSAL_REASONS.PRESENTATION_INPUT_REJECTED);
  }
  expectReason({ ...mutable(baseInput), unknownField: 1 }, FLEET_OBJECTIVE_REFUSAL_REASONS.UNKNOWN_FIELD);
});

test('fleet incident budget accepts up to its declared limit with unique collisions and frozen deterministic results', () => {
  const world = createFixtureWorld();
  const { briefing, context } = createFleetFixture(world, { incidentBudget: 1 });
  const city = evaluateCityObjective(cityInputForFleet(world));
  const taxiIds = world.taxis.map((taxi) => taxi.vehicleId);
  const input = {
    briefing,
    context,
    endedAtTick: 1400,
    fleet: { taxis: taxiIds },
    requests: servedRequests(world, 3),
    comfort: comfortInputForRides(['ride:fleet:1', 'ride:fleet:2', 'ride:fleet:3']),
    incidents: [
      { eventId: 'collision:simple:1', type: 'COLLISION', tick: 1150, vehicleId: taxiIds[0], otherVehicleId: taxiIds[1] },
    ],
    city,
  };
  const result = evaluateFleetChallenge(input);
  assert.equal(result.ok, true);
  assert.equal(result.incidents.limit, 1);
  assert.equal(result.incidents.used, 1);
  assert.equal(result.incidents.remaining, 0);
  assert.equal(result.incidents.withinBudget, true);
  assert.equal(result.incidents.verdict, 'WITHIN_BUDGET');
  assert.equal(result.incidents.incidents.length, 1);
  assert.equal(result.incidents.incidents[0].otherVehicleId, taxiIds[1]);
  assert.equal(result.composite.verdict, 'SUCCESS');
  assert.equal(result.state, 'SUCCESS');
  assertFrozen(result);
  assertReadOnly(result);
  assert.equal(world.store.listVersions(PROFILE_ID).length, 2);
  assert.equal(world.registry.state(taxiIds[0]).appliedProfileVersion, world.base.versionId);
  assertDeterministic(() => evaluateFleetChallenge(mutable(input)), (a, b) => {
    assertCanonicalEqual(a, b);
  });
});
