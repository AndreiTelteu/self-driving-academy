/**
 * Deterministic tests for PBI 355: complete V2 80-key parameter catalog (24
 * unchanged V1 M definitions + 56 documented R definitions), explicit
 * V1->V2 profile document migration strategies, exact rollback, closed
 * refusals, atomic failure recovery and the R-key estimation boundary.
 *
 * No DOM, renderer, wall clock, timers or unseeded randomness are used.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  BASE_PHYSICS_BOUNDARY,
  CANONICAL_UNITS,
  PARAMETER_CATALOG,
  PARAMETER_CATEGORIES,
  PARAMETER_DEFAULTS,
  PARAMETER_DEFINITIONS,
  PARAMETER_REASONS,
  PARAMETER_SCHEMA,
  PARAMETER_SCHEMA_KEYS,
  PARAMETER_SCHEMA_VERSION,
  PARAMETER_CATALOG_VERSION,
  PARAMETER_SUPPORT_STATUS,
  RESERVED_PARAMETER_ENTRIES,
  RESERVED_PARAMETER_KEYS,
  V1_PARAMETER_KEYS,
  getParameter,
  getParameterSupport,
  validateParameterValue,
} from '../src/sim/parameters.js';
import {
  PARAMETERS_V2_VERSION,
  V2_ESTIMATION_BOUNDARY,
  V2_INITIAL_PARAMETER_KEYS,
  V2_MIGRATION_DEFAULT_STRATEGY,
  V2_MIGRATION_MARKERS,
  V2_MIGRATION_STRATEGIES,
  V2_PARAMETER_BOUNDARY,
  V2_PARAMETER_CAPABILITY_REGISTRY,
  V2_PARAMETER_CATALOG,
  V2_PARAMETER_CATALOG_ERRORS,
  V2_PARAMETER_CATALOG_ID,
  V2_PARAMETER_CATALOG_VERSION,
  V2_PARAMETER_CATEGORY_COUNT,
  V2_PARAMETER_DEFAULTS,
  V2_PARAMETER_DEFINITIONS,
  V2_PARAMETER_REASONS,
  V2_PARAMETER_SCHEMA,
  V2_PARAMETER_SCHEMA_KEYS,
  V2_PARAMETER_SCHEMA_VERSION,
  V2_PARAMETER_SLOTS_PER_CATEGORY,
  V2_PARAMETER_SUPPORT,
  V2_PARAMETER_TOTAL_KEYS,
  V2_PARAMETER_UNITS,
  V2_RESERVED_PARAMETER_DEFINITIONS,
  V2_RESERVED_PARAMETER_KEYS,
  getParameterV2,
  getParameterV2Description,
  getParameterV2Support,
  getV2EstimationBoundary,
  hasParameterV2,
  isV2InitialKey,
  isV2ParameterEstimable,
  isV2ParameterImplemented,
  isV2ParameterKey,
  isV2ParameterLearnable,
  isV2ReservedKey,
  listParametersV2,
  validateCatalogV2,
  validateParameterAssignmentsV2,
  validateParameterValueV2,
  validateV2CatalogCompatibility,
} from '../src/sim/parameters-v2.js';
import {
  PROFILE_ACTIVATION_ORIGINS,
  PROFILE_VALUE_ORIGINS,
  createProfileStore,
  sealProfileVersionRecord,
  validateProfileDelta,
  verifyProfileVersionChecksum,
} from '../src/sim/profiles.js';
import {
  ESTIMATORS,
  ESTIMATORS_VERSION,
  ESTIMATOR_REASONS,
  ESTIMATOR_STATUS,
  estimateAll,
  estimateKey,
  listEstimators,
  validateEstimatorCandidate,
  validateEstimatorCandidates,
} from '../src/sim/estimators.js';
import {
  createMemoryStorageAdapter,
  createPersistenceRepository,
} from '../src/core/persistence.js';
import { createProfilePersistence } from '../src/core/profile-store.js';
import {
  PROFILE_EXPORT_FORMAT,
  PROFILE_EXPORT_SCHEMA_VERSION,
  PROFILE_EXPORT_UNITS,
  PROFILE_EXPORT_V2_CATALOG_VERSION,
  PROFILE_EXPORT_V2_SCHEMA_VERSION,
  PROFILE_TRANSFER_CODES,
  PROFILE_TRANSFER_STATUSES,
  PROFILE_V2_MIGRATION_VERSION,
  buildProfileExportDocument,
  commitProfileDocumentV1ToV2Migration,
  computeProfileExportChecksum,
  migrateProfileDocumentV1ToV2,
  migrateProfileDocumentV1ToV2Atomic,
  migrateProfileDocumentV1ToV2Catalog,
  rollbackProfileV2ToV1,
  sealProfileExportDocument,
} from '../src/core/profile-transfer.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

const ENGINE = 'engine-1';
const PROFILE_ID = 'profile-1';
const PLAYER = 'player:local';
const CREATED_AT = '2026-12-19T10:00:00.000Z';

const EXPECTED_R = Object.freeze([
  ['speed_delta_arterial', 'speed_pacing', 'm/s', -10, 20, 0, 'Desired difference on arterial roads'],
  ['cruise_speed_variability', 'speed_pacing', 'm/s', 0, 3, 0.3, 'Variability of the cruise target'],
  ['overtake_speed_bonus', 'speed_pacing', 'm/s', 0, 10, 2, 'Additional speed sought during overtaking'],
  ['cruise_accel_deadband', 'speed_pacing', 'm/s', 0.05, 2, 0.3, 'Tolerance band around the cruise target'],
  ['braking_jerk', 'acceleration_braking', 'm/s³', 0.2, 20, 3, 'Rate of braking increase'],
  ['throttle_release_delay', 'acceleration_braking', 's', 0, 3, 0.2, 'Delay before lifting acceleration'],
  ['launch_intensity', 'acceleration_braking', 'ratio', 0, 1, 0.6, 'Preference for strong launches'],
  ['coasting_bias', 'acceleration_braking', 'ratio', 0, 1, 0.4, 'Preference for coasting without acceleration'],
  ['cutin_brake_response', 'following_distances', 'ratio', 0, 1, 0.7, 'Reaction intensity when another vehicle cuts in'],
  ['closing_ttc_threshold', 'following_distances', 's', 0.3, 8, 3, 'Time-to-contact reaction threshold'],
  ['leader_change_delay', 'following_distances', 's', 0, 2, 0.2, 'Delay before adopting a new leader'],
  ['following_hysteresis', 'following_distances', 'm', 0, 5, 1, 'Tolerance that prevents command oscillation'],
  ['yellow_stop_probability', 'traffic_signals', 'probability', 0, 1, 0.8, 'Probability of stopping at yellow when stopping is feasible'],
  ['red_run_gap_acceptance', 'traffic_signals', 's', 0.1, 8, 2.5, 'Accepted time gap when policy crosses on red'],
  ['yellow_commit_time', 'traffic_signals', 's', 0.2, 6, 2, 'Commitment horizon on yellow'],
  ['green_launch_acceleration', 'traffic_signals', 'm/s²', 0.2, 6, 1.5, 'Acceleration used for a green launch'],
  ['rolling_stop_speed', 'stop_priority', 'm/s', 0.2, 5, 1, 'Crossing speed when a complete stop is omitted'],
  ['priority_assertiveness', 'stop_priority', 'ratio', 0, 1, 0.3, 'Preference for claiming a crossing opportunity'],
  ['allway_stop_patience', 'stop_priority', 's', 0, 10, 2, 'Additional wait at an all-way stop'],
  ['blocked_intersection_entry_probability', 'stop_priority', 'probability', 0, 1, 0, 'Probability of entering without exit space'],
  ['lane_change_duration', 'lane_change_overtaking', 's', 0.5, 5, 2, 'Preferred maneuver duration'],
  ['signal_lead_time', 'lane_change_overtaking', 's', 0, 5, 1, 'Indicator lead time before the maneuver'],
  ['signal_use_probability', 'lane_change_overtaking', 'probability', 0, 1, 1, 'Probability of using the indicator'],
  ['pass_on_right_probability', 'lane_change_overtaking', 'probability', 0, 1, 0, 'Preference for overtaking on the right where the map permits it'],
  ['lane_center_offset', 'lateral_control_turns', 'm', -1, 1, 0, 'Preferred displacement from lane center'],
  ['steering_response_time', 'lateral_control_turns', 's', 0.05, 1.5, 0.3, 'Response time of commanded steering'],
  ['steering_rate_limit', 'lateral_control_turns', 'rad/s', 0.1, 4, 1, 'Preferred steering-rate limit'],
  ['turn_entry_speed', 'lateral_control_turns', 'm/s', 1, 18, 5, 'Preferred corner entry speed'],
  ['turn_exit_acceleration', 'lateral_control_turns', 'm/s²', 0.2, 6, 1.5, 'Preferred corner exit acceleration'],
  ['corner_cutting_bias', 'lateral_control_turns', 'ratio', 0, 1, 0, 'Preference for shortening the corner line'],
  ['lateral_clearance', 'lateral_control_turns', 'm', 0.1, 3, 0.8, 'Desired lateral clearance from obstacles'],
  ['lateral_correction_deadband', 'lateral_control_turns', 'm', 0, 0.6, 0.1, 'Tolerance for lateral deviation'],
  ['route_time_weight', 'routes_recovery', 'weight', 0, 1, 0.6, 'Preference for short duration'],
  ['route_distance_weight', 'routes_recovery', 'weight', 0, 1, 0.3, 'Preference for short distance'],
  ['route_turn_penalty', 'routes_recovery', 's/turn', 0, 20, 2, 'Perceived cost of a turn'],
  ['route_signal_penalty', 'routes_recovery', 's/signal', 0, 60, 5, 'Perceived cost of a traffic signal'],
  ['route_congestion_penalty', 'routes_recovery', 'ratio', 0, 2, 0.5, 'Sensitivity to congestion'],
  ['reroute_patience', 'routes_recovery', 's', 2, 120, 20, 'Wait before rerouting'],
  ['u_turn_willingness', 'routes_recovery', 'probability', 0, 1, 0, 'Willingness to make a U-turn in modeled contexts'],
  ['reverse_recovery_duration', 'routes_recovery', 's', 0, 8, 2, 'Preferred reversing duration during recovery'],
  ['pedestrian_yield_probability', 'pedestrians_hazards', 'probability', 0, 1, 1, 'Probability of yielding at a relevant opportunity'],
  ['pedestrian_clearance', 'pedestrians_hazards', 'm', 0.1, 6, 2, 'Desired clearance from a pedestrian'],
  ['hazard_reaction_delay', 'pedestrians_hazards', 's', 0, 3, 0.5, 'Delay to a hazard stimulus'],
  ['obstacle_clearance', 'pedestrians_hazards', 'm', 0.1, 4, 1, 'Desired clearance from an obstacle'],
  ['emergency_brake_intensity', 'pedestrians_hazards', 'ratio', 0, 1, 1, 'Fraction of emergency braking capability'],
  ['evasive_steer_willingness', 'pedestrians_hazards', 'probability', 0, 1, 0.3, 'Willingness to make an evasive steer'],
  ['crosswalk_approach_speed', 'pedestrians_hazards', 'm/s', 0.5, 15, 5, 'Approach speed to a crosswalk'],
  ['horn_use_probability', 'pedestrians_hazards', 'probability', 0, 1, 0.1, 'Probability of using the horn at a defined opportunity'],
  ['pickup_approach_speed', 'pickup_passenger_comfort', 'm/s', 0.5, 8, 3, 'Approach speed to pickup'],
  ['pickup_curb_distance', 'pickup_passenger_comfort', 'm', 0.1, 2, 0.5, 'Preferred distance from the curb at pickup'],
  ['pickup_stop_precision', 'pickup_passenger_comfort', 'm', 0.2, 5, 1, 'Stopping-position tolerance'],
  ['pickup_dwell_time', 'pickup_passenger_comfort', 's', 1, 10, 3, 'Preferred dwell at pickup'],
  ['dropoff_approach_speed', 'pickup_passenger_comfort', 'm/s', 0.5, 8, 3, 'Approach speed to dropoff'],
  ['dropoff_curb_distance', 'pickup_passenger_comfort', 'm', 0.1, 2, 0.5, 'Preferred distance from the curb at dropoff'],
  ['occupied_acceleration_scale', 'pickup_passenger_comfort', 'ratio', 0.3, 1.5, 0.85, 'Acceleration modifier with a passenger'],
  ['occupied_lateral_accel_scale', 'pickup_passenger_comfort', 'ratio', 0.3, 1.5, 0.85, 'Lateral-acceleration modifier with a passenger'],
]);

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

function resealV1VersionInDoc(documentInput, index, mutate) {
  const doc = clone(documentInput);
  const content = clone(doc.profile.versions[index]);
  delete content.checksum;
  mutate(content);
  doc.profile.versions[index] = clone(sealProfileVersionRecord(content));
  return resealDoc(doc);
}

function resealV2VersionInDoc(documentInput, index, mutate) {
  const doc = clone(documentInput);
  const content = clone(doc.profile.versions[index]);
  delete content.checksum;
  mutate(content);
  doc.profile.versions[index] = clone(sealProfileVersionRecord(content));
  return resealDoc(doc);
}

function createV1Chain(options = {}) {
  const engineVersion = options.engineVersion ?? ENGINE;
  const profileId = options.profileId ?? PROFILE_ID;
  const baseUrban = options.baseUrban ?? 0;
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
      newValue: 2,
    }],
  });
  assert.equal(manualResult.ok, true, `derive manual failed: ${manualResult.code}`);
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
  assert.equal(learningResult.ok, true, `derive learning failed: ${learningResult.code}`);
  const learning = learningResult.version;
  const versions = [base, manual, learning];
  return {
    store,
    versions,
    base,
    manual,
    learning: learningResult.version,
    versions,
  };
}

function createV1Document(options = {}) {
  const chain = createV1Chain(options);
  const built = buildProfileExportDocument({
    engineVersion: options.engineVersion ?? ENGINE,
    createdAt: CREATED_AT,
    profileId: options.profileId ?? PROFILE_ID,
    playerId: PLAYER,
    versions: chain.versions,
  });
  assert.equal(built.ok, true, `${built.code} ${built.message} ${built.path}`);
  return { chain, document: built.document };
}

/* -------------------------------------------------------------------------- */
/* V2 catalog schema, definitions, support and validation                     */
/* -------------------------------------------------------------------------- */

test('V2 catalog publishes schemaVersion 2 / catalogVersion 2 with 80 keys and 10x8 layout', () => {
  assert.equal(PARAMETERS_V2_VERSION, '355-parameters-v2');
  assert.equal(V2_PARAMETER_SCHEMA_VERSION, 2);
  assert.equal(V2_PARAMETER_CATALOG_VERSION, 2);
  assert.equal(PROFILE_EXPORT_V2_SCHEMA_VERSION, 2);
  assert.equal(PROFILE_EXPORT_V2_CATALOG_VERSION, 2);
  assert.equal(V2_PARAMETER_UNITS, 'SI');
  assert.equal(V2_PARAMETER_TOTAL_KEYS, 80);
  assert.equal(V2_PARAMETER_CATEGORY_COUNT, 10);
  assert.equal(V2_PARAMETER_SLOTS_PER_CATEGORY, 8);
  assert.equal(V2_INITIAL_PARAMETER_KEYS.length, 24);
  assert.equal(V2_RESERVED_PARAMETER_KEYS.length, 56);
  assert.equal(V2_PARAMETER_SCHEMA.schemaVersion, 2);
  assert.equal(V2_PARAMETER_SCHEMA.catalogVersion, 2);
  assert.equal(V2_PARAMETER_SCHEMA.catalogId, V2_PARAMETER_CATALOG_ID);
  assert.equal(V2_PARAMETER_SCHEMA.layout, '10 categories x 8 slots');
  assert.deepEqual(V2_PARAMETER_SCHEMA.stageCounts, { M: 24, R: 56 });
  assert.equal(V2_PARAMETER_CATALOG.id, V2_PARAMETER_CATALOG_ID);
  assert.equal(V2_PARAMETER_CATALOG.version, PARAMETERS_V2_VERSION);

  assert.equal(PARAMETER_CATEGORIES.length, 10);
  assert.equal(V2_PARAMETER_SCHEMA.categories, PARAMETER_CATEGORIES);
  assert.equal(V2_PARAMETER_CATALOG.categories, PARAMETER_CATEGORIES);
  let slots = 0;
  for (const category of PARAMETER_CATEGORIES) {
    assert.equal(category.slots.length, 8);
    slots += category.slots.length;
  }
  assert.equal(slots, 80);
  assert.equal(V2_PARAMETER_SCHEMA_KEYS.length, 80);
  assert.deepEqual(V2_PARAMETER_SCHEMA_KEYS, PARAMETER_SCHEMA_KEYS);
  assert.equal(new Set(V2_PARAMETER_SCHEMA_KEYS).size, 80);
  assert.equal(V2_PARAMETER_DEFINITIONS.length, 80);
  assert.equal(V2_RESERVED_PARAMETER_DEFINITIONS.length, 56);
  assert.equal(Object.keys(V2_PARAMETER_DEFAULTS).length, 80);
  assert.deepEqual(
    [...V2_INITIAL_PARAMETER_KEYS, ...V2_RESERVED_PARAMETER_KEYS].sort(),
    [...PARAMETER_SCHEMA_KEYS].sort(),
  );
  assert.equal(V2_PARAMETER_CATALOG.v1Definitions, PARAMETER_DEFINITIONS);
  assert.equal(V2_PARAMETER_CATALOG.v1Keys, V2_INITIAL_PARAMETER_KEYS);
  assert.equal(V2_PARAMETER_CATALOG.reservedKeys, V2_RESERVED_PARAMETER_KEYS);
  assert.equal(V2_PARAMETER_CATALOG.defaults, V2_PARAMETER_DEFAULTS);
  assert.equal(V2_PARAMETER_CATALOG.support, V2_PARAMETER_SUPPORT);
  assert.equal(V2_PARAMETER_CATALOG.boundary, V2_PARAMETER_BOUNDARY);

  // V1 contract stays intact and byte-compatible.
  assert.equal(PARAMETER_SCHEMA.schemaVersion, 1);
  assert.equal(PARAMETER_SCHEMA.catalogVersion, 1);
  assert.equal(PARAMETER_CATALOG.schemaVersion, 1);
  assert.equal(PARAMETER_CATALOG.catalogVersion, 1);
  assert.equal(PARAMETER_DEFINITIONS.length, 24);
  assert.equal(RESERVED_PARAMETER_ENTRIES.length, 56);
  assert.equal(Object.keys(PARAMETER_DEFAULTS).length, 24);
  assert.equal(PARAMETER_SCHEMA_VERSION, 1);
  assert.equal(PARAMETER_CATALOG_VERSION, 1);
  assert.equal(validateParameterValue('overtake_speed_bonus', 2).reason, PARAMETER_REASONS.KEY_EXTENSION_STAGE);
  assert.equal(getParameter('overtake_speed_bonus').unit, null);
  assert.equal(getParameter('overtake_speed_bonus').default, null);

  // The 24 M entries are the exact unchanged frozen V1 definition objects.
  const v2M = V2_PARAMETER_DEFINITIONS.filter((definition) => definition.stage === 'M');
  assert.equal(v2M.length, 24);
  for (let index = 0; index < PARAMETER_DEFINITIONS.length; index += 1) {
    assert.equal(v2M[index], PARAMETER_DEFINITIONS[index]);
    assert.deepEqual(v2M[index], PARAMETER_DEFINITIONS[index]);
    assert.equal(V2_PARAMETER_CATALOG.v1Definitions[index], PARAMETER_DEFINITIONS[index]);
  }
  assert.equal(V2_PARAMETER_CATALOG.capabilityRegistry, V2_PARAMETER_CAPABILITY_REGISTRY);
  assert.deepEqual(Object.keys(V2_PARAMETER_CAPABILITY_REGISTRY), [...V1_PARAMETER_KEYS]);
  assert.equal(Object.keys(V2_PARAMETER_CAPABILITY_REGISTRY).length, 24);
  assert.equal(validateCatalogV2(V2_PARAMETER_CATALOG).ok, true);
  assert.deepEqual(validateCatalogV2(V2_PARAMETER_CATALOG).errors, []);
  assertFrozenDeep(V2_PARAMETER_CATALOG);
  assertFrozenDeep(V2_PARAMETER_SCHEMA);
  assertFrozenDeep(V2_PARAMETER_DEFAULTS);
  assertFrozenDeep(V2_PARAMETER_SUPPORT);
  assertFrozenDeep(V2_ESTIMATION_BOUNDARY);
});

test('all 56 R keys publish the exact documented units/domains/defaults/descriptions and remain reserved/not estimable', () => {
  assert.equal(EXPECTED_R.length, 56);
  assert.equal(new Set(EXPECTED_R.map(([key]) => key)).size, 56);
  assert.deepEqual(
    EXPECTED_R.map(([key]) => key).sort(),
    [...RESERVED_PARAMETER_KEYS].sort(),
  );
  const canonicalUnits = new Set(Object.values(CANONICAL_UNITS));
  for (const [key, category, unit, min, max, defaultValue, role] of EXPECTED_R) {
    const definition = getParameterV2(key);
    assert.notEqual(definition, null, key);
    assert.equal(definition.key, key);
    assert.equal(definition.category, category, `${key} category`);
    assert.equal(definition.unit, unit, `${key} unit`);
    assert.ok(canonicalUnits.has(definition.unit), `${key} canonical unit`);
    assert.equal(definition.min, min, `${key} min`);
    assert.equal(definition.max, max, `${key} max`);
    assert.equal(definition.default, defaultValue, `${key} default`);
    assert.equal(definition.role, role, `${key} role`);
    assert.equal(definition.description, role, `${key} description`);
    assert.equal(getParameterV2Description(key), role);
    assert.equal(V2_PARAMETER_DEFAULTS[key], defaultValue);
    assert.equal(definition.stage, 'R');
    assert.equal(definition.initialLearningTarget, false);
    assert.equal(definition.reserved, true);
    assert.equal(definition.status, PARAMETER_SUPPORT_STATUS.RESERVED);
    assert.equal(definition.implemented, false);
    assert.equal(definition.estimable, false);
    assert.equal(definition.learnable, false);
    assert.equal(definition.evidence, null);
    assert.ok(Array.isArray(definition.safetyCaps));
    assert.equal(definition.default >= definition.min && definition.default <= definition.max, true);
    assert.equal(isV2ParameterKey(key), true);
    assert.equal(isV2ReservedKey(key), true);
    assert.equal(isV2InitialKey(key), false);
    assert.equal(hasParameterV2(key), true);
    assert.equal(isV2ParameterImplemented(key), false);
    assert.equal(isV2ParameterEstimable(key), false);
    assert.equal(isV2ParameterLearnable(key), false);
    assert.deepEqual(getParameterV2Support(key), {
      key,
      status: 'RESERVED',
      implemented: false,
      estimable: false,
      learnable: false,
      reserved: true,
      stage: 'R',
    });
    assert.deepEqual(V2_PARAMETER_SUPPORT[key], getParameterV2Support(key));
    assertFrozenDeep(definition);
  }
  for (const key of V1_PARAMETER_KEYS) {
    const definition = getParameterV2(key);
    assert.equal(definition, getParameter(key));
    assert.equal(definition.stage, 'M');
    assert.equal(definition.implemented, true);
    assert.equal(definition.estimable, false);
    assert.equal(definition.status, PARAMETER_SUPPORT_STATUS.SUPPORTED);
    assert.equal(isV2InitialKey(key), true);
    assert.equal(isV2ReservedKey(key), false);
    assert.equal(isV2ParameterImplemented(key), true);
    assert.equal(isV2ParameterEstimable(key), false);
    assert.equal(isV2ParameterLearnable(key), false);
    assert.equal(getParameterV2Support(key).learnable, false);
    assert.equal(V2_PARAMETER_SUPPORT[key].reserved, false);
    assert.equal(V2_PARAMETER_SUPPORT[key].stage, 'M');
  }
  assert.equal(listParametersV2().length, 80);
  assert.equal(listParametersV2('M').length, 24);
  assert.equal(listParametersV2('R').length, 56);
  assert.equal(listParametersV2('X').length, 0);
  assert.equal(getParameterV2('not_a_parameter'), null);
  assert.equal(getParameterV2(null), null);
  assert.equal(hasParameterV2('not_a_parameter'), false);
  assert.equal(isV2ParameterKey(42), false);
  assert.equal(getParameterV2Support('not_a_parameter'), null);
  assert.equal(getParameterV2Description('not_a_parameter'), null);
  assert.equal(Object.isFrozen(V2_PARAMETER_CAPABILITY_REGISTRY), true);

  // Boundary vs V1 catalog and base physics is explicit.
  assert.equal(V2_PARAMETER_BOUNDARY.v1RegistrySource, 'src/sim/parameters.js');
  assert.equal(V2_PARAMETER_BOUNDARY.v1SchemaVersion, 1);
  assert.equal(V2_PARAMETER_BOUNDARY.v1CatalogVersion, 1);
  assert.equal(V2_PARAMETER_BOUNDARY.v1DefinitionsReusedUnchanged, true);
  assert.equal(V2_PARAMETER_BOUNDARY.v1DefinitionCount, 24);
  assert.equal(V2_PARAMETER_BOUNDARY.v2ReservedDefinitionCount, 56);
  assert.deepEqual(V2_PARAMETER_BOUNDARY.implementedReservedKeys, []);
  assert.deepEqual(V2_PARAMETER_BOUNDARY.estimableReservedKeys, []);
  assert.deepEqual(V2_PARAMETER_BOUNDARY.learnableKeys, []);
  assert.deepEqual(V2_PARAMETER_BOUNDARY.policyConsumersForReservedKeys, []);
  assert.equal(V2_PARAMETER_BOUNDARY.v2EstimatorsImplemented, false);
  assert.equal(V2_PARAMETER_BOUNDARY.reservedDefaultsUsedAsEvidence, false);
  assert.equal(V2_PARAMETER_BOUNDARY.reservedDefaultsUsedByPhysics, false);
  assert.equal(V2_PARAMETER_BOUNDARY.basePhysicsSource, BASE_PHYSICS_BOUNDARY.source);
  assert.equal(V2_PARAMETER_BOUNDARY.basePhysicsStyleCatalog, false);
  assert.deepEqual(V2_PARAMETER_BOUNDARY.basePhysicsStyleParameterKeys, []);
  assert.equal(V2_PARAMETER_BOUNDARY.v1StoredRowsRewrittenInPlace, false);
  assert.equal(V2_PARAMETER_BOUNDARY.liveWiring, false);
  const styleKeys = new Set(V2_PARAMETER_SCHEMA_KEYS);
  for (const constantName of Object.keys(BASE_PHYSICS_BOUNDARY.constants)) {
    assert.equal(styleKeys.has(constantName), false, `${constantName} is not a style key`);
  }
});

test('V2 compatibility, value/assignment validation and catalog self-validation use closed refusals', () => {
  assert.equal(validateV2CatalogCompatibility({ schemaVersion: 2, catalogVersion: 2, units: 'SI' }).ok, true);
  assert.equal(validateV2CatalogCompatibility({ schemaVersion: 1, catalogVersion: 1, units: 'SI' }).reason, 'SCHEMA_VERSION_UNSUPPORTED');
  assert.equal(validateV2CatalogCompatibility({ schemaVersion: 2, catalogVersion: 1, units: 'SI' }).reason, 'CATALOG_VERSION_UNSUPPORTED');
  assert.equal(validateV2CatalogCompatibility({ schemaVersion: 2, catalogVersion: 3, units: 'SI' }).reason, 'CATALOG_VERSION_UNSUPPORTED');
  assert.equal(validateV2CatalogCompatibility({ schemaVersion: 2, catalogVersion: 2, units: 'imperial' }).reason, 'UNITS_UNSUPPORTED');
  assert.equal(validateV2CatalogCompatibility({ schemaVersion: 2, catalogVersion: 2 }).reason, 'UNITS_UNSUPPORTED');
  assert.equal(validateV2CatalogCompatibility(null).reason, 'SCHEMA_VERSION_UNSUPPORTED');
  assert.equal(validateV2CatalogCompatibility([]).reason, 'SCHEMA_VERSION_UNSUPPORTED');

  const urban = validateParameterValueV2('speed_delta_urban', 0, { unit: 'm/s', requireUnit: true });
  assert.equal(urban.ok, true);
  assert.equal(urban.reason, null);
  assert.equal(urban.unit, 'm/s');
  assert.equal(urban.stage, 'M');
  assert.equal(urban.implemented, true);
  assert.equal(urban.estimable, false);
  assertFrozenDeep(urban);

  const rValid = validateParameterValueV2('overtake_speed_bonus', 2, { unit: 'm/s' });
  assert.equal(rValid.ok, true);
  assert.equal(rValid.stage, 'R');
  assert.equal(rValid.status, 'RESERVED');
  assert.equal(rValid.implemented, false);
  assert.equal(rValid.estimable, false);
  assert.equal(rValid.learnable, false);
  assert.equal(validateParameterValueV2('overtake_speed_bonus', 0, { unit: 'm/s' }).ok, true);
  assert.equal(validateParameterValueV2('overtake_speed_bonus', 10, { unit: 'm/s' }).ok, true);
  assert.equal(validateParameterValueV2('lane_center_offset', -1, { unit: 'm' }).ok, true);
  assert.equal(validateParameterValueV2('lane_center_offset', 1, { unit: 'm' }).ok, true);

  const unknown = validateParameterValueV2('not_a_parameter', 1);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, V2_PARAMETER_REASONS.UNKNOWN_PARAMETER);
  assert.equal(validateParameterValueV2(null, 1).reason, 'UNKNOWN_PARAMETER');
  const wrongUnit = validateParameterValueV2('speed_delta_urban', 0, { unit: 'km/h' });
  assert.equal(wrongUnit.ok, false);
  assert.equal(wrongUnit.reason, 'UNIT_MISMATCH');
  assert.equal(wrongUnit.expectedUnit, 'm/s');
  assert.equal(validateParameterValueV2('overtake_speed_bonus', 2, { unit: 's' }).reason, 'UNIT_MISMATCH');
  assert.equal(validateParameterValueV2('overtake_speed_urban', 0).reason, 'UNKNOWN_PARAMETER');
  assert.equal(validateParameterValueV2('speed_delta_urban', 0, { requireUnit: true }).reason, 'UNIT_MISMATCH');
  for (const nonFinite of [Number.NaN, Infinity, -Infinity, '0', null, undefined, {}, true]) {
    assert.equal(validateParameterValueV2('speed_delta_urban', nonFinite).reason, 'VALUE_NOT_FINITE');
  }
  assert.equal(validateParameterValueV2('speed_delta_urban', -8.001).reason, 'VALUE_OUT_OF_RANGE');
  assert.equal(validateParameterValueV2('speed_delta_urban', 15.001).reason, 'VALUE_OUT_OF_RANGE');
  assert.equal(validateParameterValueV2('overtake_speed_bonus', 11, { unit: 'm/s' }).reason, 'VALUE_OUT_OF_RANGE');

  const unset = validateParameterValueV2('overtake_speed_bonus', null, { unit: 'm/s', allowUnset: true });
  assert.equal(unset.ok, true);
  assert.equal(unset.value, null);
  assert.equal(unset.unset, true);
  assert.equal(unset.marker, V2_MIGRATION_MARKERS.RESERVED_UNSET);
  assert.equal(unset.implemented, false);
  assert.equal(unset.estimable, false);
  assert.equal(validateParameterValueV2('overtake_speed_bonus', null).reason, 'VALUE_NOT_FINITE');
  assert.equal(validateParameterValueV2('speed_delta_urban', null, { allowUnset: true }).reason, 'VALUE_NOT_FINITE');

  const assignmentsOk = validateParameterAssignmentsV2([
    { key: 'speed_delta_urban', value: 1, unit: 'm/s' },
    { key: 'overtake_speed_bonus', value: 2, unit: 'm/s' },
  ]);
  assert.equal(assignmentsOk.ok, true);
  assert.equal(assignmentsOk.accepted.length, 2);
  assert.equal(validateParameterAssignmentsV2([]).reasons[0], 'ENTRIES_EMPTY');
  const assignmentsBad = validateParameterAssignmentsV2([
    { key: 'speed_delta_urban', value: 1, unit: 'm/s' },
    { key: 'speed_delta_urban', value: 2, unit: 'm/s' },
    { key: 'unknown_key', value: 1 },
    { key: 'overtake_speed_bonus', value: 2, unit: 'km/h' },
  ]);
  assert.equal(assignmentsBad.ok, false);
  assert.deepEqual(assignmentsBad.accepted, []);
  for (const reason of ['DUPLICATE_KEY', 'UNKNOWN_PARAMETER', 'UNIT_MISMATCH']) {
    assert.ok(assignmentsBad.reasons.includes(reason), reason);
  }

  const cloneCatalog = () => clone(V2_PARAMETER_CATALOG);
  const wrongSchema = cloneCatalog();
  wrongSchema.schemaVersion = 1;
  assert.ok(validateCatalogV2(wrongSchema).codes.includes(V2_PARAMETER_CATALOG_ERRORS.SCHEMA_VERSION_UNSUPPORTED));
  const wrongCatalog = cloneCatalog();
  wrongCatalog.catalogVersion = 1;
  assert.ok(validateCatalogV2(wrongCatalog).codes.includes(V2_PARAMETER_CATALOG_ERRORS.CATALOG_VERSION_UNSUPPORTED));
  const wrongUnits = cloneCatalog();
  wrongUnits.units = 'imperial';
  assert.ok(validateCatalogV2(wrongUnits).codes.includes(V2_PARAMETER_CATALOG_ERRORS.UNITS_UNSUPPORTED));
  const wrongId = cloneCatalog();
  wrongId.id = 'other';
  assert.ok(validateCatalogV2(wrongId).codes.includes(V2_PARAMETER_CATALOG_ERRORS.CATALOG_IDENTITY_INVALID));
  const wrongLayout = cloneCatalog();
  wrongLayout.categories = wrongLayout.categories.slice(0, 9);
  assert.ok(validateCatalogV2(wrongLayout).codes.includes(V2_PARAMETER_CATALOG_ERRORS.CATALOG_LAYOUT_INVALID));
  const wrongSlotCount = cloneCatalog();
  wrongSlotCount.categories[0].slots.pop();
  assert.ok(validateCatalogV2(wrongSlotCount).codes.includes(V2_PARAMETER_CATALOG_ERRORS.CATALOG_LAYOUT_INVALID));
  const wrongKeyCount = cloneCatalog();
  wrongKeyCount.totalKeys = 79;
  assert.ok(validateCatalogV2(wrongKeyCount).codes.includes(V2_PARAMETER_CATALOG_ERRORS.SCHEMA_KEY_COUNT_INVALID));
  const missingDef = cloneCatalog();
  missingDef.definitions.pop();
  assert.ok(validateCatalogV2(missingDef).codes.includes(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_SET_INVALID));
  const changedM = cloneCatalog();
  changedM.definitions[0].default = 9;
  assert.ok(validateCatalogV2(changedM).codes.includes(V2_PARAMETER_CATALOG_ERRORS.V1_DEFINITION_MISMATCH));
  const rUnit = cloneCatalog();
  rUnit.definitions.find((definition) => definition.key === 'overtake_speed_bonus').unit = 'furlongs';
  assert.ok(validateCatalogV2(rUnit).codes.includes(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_UNIT_INVALID));
  const rRange = cloneCatalog();
  const rDef = rRange.definitions.find((definition) => definition.key === 'overtake_speed_bonus');
  rDef.min = 5;
  rDef.max = 0;
  assert.ok(validateCatalogV2(rRange).codes.includes(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_RANGE_INVALID));
  const rDefault = cloneCatalog();
  rDefault.definitions.find((definition) => definition.key === 'overtake_speed_bonus').default = 99;
  assert.ok(validateCatalogV2(rDefault).codes.includes(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_DEFAULT_OUT_OF_RANGE));
  const rRole = cloneCatalog();
  rRole.definitions.find((definition) => definition.key === 'overtake_speed_bonus').role = '';
  assert.ok(validateCatalogV2(rRole).codes.includes(V2_PARAMETER_CATALOG_ERRORS.RESERVED_DEFINITION_INVALID));
  const rEvidence = cloneCatalog();
  rEvidence.definitions.find((definition) => definition.key === 'overtake_speed_bonus').evidence = { minEpisodes: 1 };
  assert.ok(validateCatalogV2(rEvidence).codes.includes(V2_PARAMETER_CATALOG_ERRORS.RESERVED_DEFINITION_HAS_EVIDENCE));
  const rStatus = cloneCatalog();
  rStatus.definitions.find((definition) => definition.key === 'overtake_speed_bonus').implemented = true;
  assert.ok(validateCatalogV2(rStatus).codes.includes(V2_PARAMETER_CATALOG_ERRORS.RESERVED_SUPPORT_INVALID));
  const rLearnable = cloneCatalog();
  rLearnable.definitions.find((definition) => definition.key === 'overtake_speed_bonus').learnable = true;
  assert.ok(validateCatalogV2(rLearnable).codes.includes(V2_PARAMETER_CATALOG_ERRORS.RESERVED_SUPPORT_INVALID));
  assert.deepEqual(validateCatalogV2(null).codes, [V2_PARAMETER_CATALOG_ERRORS.CATALOG_INVALID]);
});

/* -------------------------------------------------------------------------- */
/* Explicit V1 -> V2 profile document migration                               */
/* -------------------------------------------------------------------------- */

test('default V1->V2 catalog migration keeps V1 data byte-identical, marks catalog defaults and preserves provenance', () => {
  const { document: v1Document, chain } = createV1Document();
  const v1Text = canonicalJSON(v1Document);
  const inputSnapshot = canonicalJSON(v1Document);
  const migrated = migrateProfileDocumentV1ToV2Catalog(v1Document);
  assert.equal(migrated.ok, true, `${migrated.code} ${migrated.message} ${migrated.path}`);
  assert.equal(migrated.status, 'MIGRATED');
  assert.equal(migrated.schemaVersion, 2);
  assert.equal(migrated.catalogVersion, 2);
  assert.equal(migrated.strategy, V2_MIGRATION_DEFAULT_STRATEGY);
  assert.equal(migrated.missingKeyStrategy, 'CATALOG_DEFAULTS');
  assert.equal(migrated.addedDefaultKeys.length, 56);
  assert.equal(migrated.preservedV1Checksum, v1Document.checksum);
  assert.equal(migrated.sourceUntouched, true);
  assertFrozenDeep(migrated);

  // Source is untouched and the output is a new independent document.
  assert.equal(canonicalJSON(v1Document), inputSnapshot);
  assert.equal(canonicalJSON(v1Document), v1Text);
  assert.notEqual(migrated.document, v1Document);

  const v2 = migrated.document;
  assert.equal(v2.format, PROFILE_EXPORT_FORMAT);
  assert.equal(v2.formatVersion, 1);
  assert.equal(v2.schemaVersion, 2);
  assert.equal(v2.catalogVersion, 2);
  assert.equal(v2.units, 'SI');
  assert.equal(v2.createdAt, v1Document.createdAt);
  assert.equal(v2.engineVersion, ENGINE);
  assert.equal(v2.profile.catalogVersion, 2);
  assert.equal(v2.profile.profileId, PROFILE_ID);
  assert.equal(v2.profile.playerId, PLAYER);
  assert.equal(v2.profile.activeVersionId, 'v3');
  assert.equal(v2.profile.sourceCategory, v1Document.profile.sourceCategory);
  assert.deepEqual(v2.profile.activation, v1Document.profile.activation);
  assert.equal(v2.checksum, computeProfileExportChecksum(v2));
  assert.match(v2.checksum, /^[0-9a-f]{64}$/);

  // migratedFrom keeps the complete original V1 document + checksum + version checksums.
  assert.equal(v2.migratedFrom.migrationVersion, PROFILE_V2_MIGRATION_VERSION);
  assert.equal(v2.migratedFrom.checksum, v1Document.checksum);
  assert.equal(v2.migratedFrom.schemaVersion, 1);
  assert.equal(v2.migratedFrom.catalogVersion, 1);
  assert.equal(v2.migratedFrom.targetSchemaVersion, 2);
  assert.equal(v2.migratedFrom.targetCatalogVersion, 2);
  assert.equal(v2.migratedFrom.strategy, 'CATALOG_DEFAULTS');
  assertCanonicalEqual(v2.migratedFrom.document, v1Document, 'migratedFrom retains exact V1 document');
  for (const version of v1Document.profile.versions) {
    assert.equal(v2.migratedFrom.versionChecksums[version.versionId], version.checksum);
  }
  assert.equal(canonicalJSON(v2.migratedFrom.document), v1Text);

  // Versions keep identity/depth/history/provenance/delta/source lists and canonical units.
  assert.equal(v2.profile.versions.length, v1Document.profile.versions.length);
  assert.deepEqual(
    v2.profile.versions.map((version) => version.versionId),
    v1Document.profile.versions.map((version) => version.versionId),
  );
  for (let index = 0; index < v1Document.profile.versions.length; index += 1) {
    const before = v1Document.profile.versions[index];
    const after = v2.profile.versions[index];
    assert.equal(after.versionId, before.versionId);
    assert.equal(after.parentVersionId, before.parentVersionId);
    assert.equal(after.depth, before.depth);
    assert.equal(after.schemaVersion, 2);
    assert.equal(after.catalogVersion, 2);
    assert.equal(after.units, 'SI');
    assert.equal(after.engineVersion, before.engineVersion);
    assert.equal(after.createdAt, before.createdAt);
    assert.equal(after.createdTick, before.createdTick);
    assert.equal(after.sourceCategory, before.sourceCategory);
    assert.deepEqual(after.provenance, before.provenance);
    assert.deepEqual(after.sourceSegmentIds, before.sourceSegmentIds);
    assert.deepEqual(after.sourceInterventionIds, before.sourceInterventionIds);
    if (before.delta !== null) assert.deepEqual(after.delta, before.delta);
    assert.equal(verifyProfileVersionChecksum(after).ok, true);
    assert.equal(verifyProfileVersionChecksum(before).ok, true);
    for (const key of V1_PARAMETER_KEYS) {
      assert.equal(after.parameters[key], before.parameters[key], `${key} value preserved`);
      assert.deepEqual(after.evidenceByParameter[key], before.evidenceByParameter[key], `${key} V1 provenance preserved`);
    }
    for (const key of V2_RESERVED_PARAMETER_KEYS) {
      const definition = getParameterV2(key);
      assert.equal(after.parameters[key], definition.default, `${key} catalog default`);
      const evidence = after.evidenceByParameter[key];
      assert.deepEqual(evidence, {
        key,
        unit: definition.unit,
        origin: 'DEFAULT',
        reason: 'CATALOG_DEFAULT',
        segmentId: null,
        interventionId: null,
        evidence: null,
        defaulted: true,
      });
      for (const field of ['confidence', 'uncertainty', 'samples', 'episodes']) {
        assert.equal(Object.prototype.hasOwnProperty.call(evidence, field), false, `no fabricated ${field}`);
      }
    }
  }
  const manualDelta = v2.profile.versions[1].delta;
  assert.equal(manualDelta.changes[0].oldValue, 0);
  assert.equal(manualDelta.changes[0].newValue, 2);
  assert.equal(manualDelta.changes[0].unit, 'm/s');
  assert.equal(manualDelta.interventionId, 'intervention-v2');
  const learningDelta = v2.profile.versions[2].delta;
  assert.equal(learningDelta.segmentId, 'segment-v3');
  assert.equal(learningDelta.changes[0].newValue, 4);
  assert.equal(learningDelta.changes[0].origin, 'LEARNED');
  assert.deepEqual(learningDelta.changes[0].evidence, { episodes: 4, quality: 0.8 });
  assert.equal(v2.profile.versions[2].provenance.origin, PROFILE_VALUE_ORIGINS.LEARNED);

  // Explicit markers for all 80 keys and aggregates.
  assert.deepEqual(v2.profile.reservedKeys, {});
  assert.deepEqual(v2.profile.reservedKeyStates, {});
  assert.equal(Object.keys(v2.profile.keyStates).length, 80);
  for (const key of V1_PARAMETER_KEYS) {
    assert.deepEqual(v2.profile.keyStates[key], { state: 'SUPPORTED', origin: 'INHERITED_V1' });
  }
  for (const key of V2_RESERVED_PARAMETER_KEYS) {
    assert.deepEqual(v2.profile.keyStates[key], { state: 'DEFAULT_ONLY', origin: 'DEFAULT' });
  }
  assert.equal(v2.aggregates.counts.versions, 3);
  assert.equal(v2.aggregates.counts.parameters, 80 * 3);
  assert.equal(v2.aggregates.counts.reservedParameters, 0);
  assert.equal(v2.aggregates.evidence.length, 80);
  assert.equal(v2.aggregates.indicators.length, 80);
  const addedEvidence = v2.aggregates.evidence.find((row) => row.key === 'overtake_speed_bonus');
  assert.deepEqual(addedEvidence, {
    key: 'overtake_speed_bonus',
    unit: 'm/s',
    versionId: 'v3',
    state: 'NO_EVIDENCE',
    effectiveCount: 0,
    quality: null,
    uncertainty: null,
    sourceSegments: [],
    reason: 'CATALOG_DEFAULT',
  });
  const addedIndicator = v2.aggregates.indicators.find((row) => row.id === 'overtake_speed_bonus');
  assert.deepEqual(addedIndicator, {
    id: 'overtake_speed_bonus',
    unit: 'm/s',
    state: 'NO_EVIDENCE',
    value: 2,
    sampleSize: 0,
    reason: 'CATALOG_DEFAULT',
  });
  assert.equal(addedEvidence.effectiveCount, 0);
  assert.equal(addedEvidence.quality, null);
  assert.equal(addedEvidence.uncertainty, null);

  // Explicit routing through legacy helper with catalogVersion 2 matches.
  const routed = migrateProfileDocumentV1ToV2(v1Document, { catalogVersion: 2 });
  assert.equal(routed.ok, true);
  assert.equal(routed.catalogVersion, 2);
  assertCanonicalEqual(routed.document, migrated.document, 'routed V2 catalog migration deterministic');
});

test('RESERVED_UNSET strategy leaves R keys null without invented values; explicit defaults open only verified keys', () => {
  const { document: v1Document } = createV1Document();
  const v1Text = canonicalJSON(v1Document);
  const unset = migrateProfileDocumentV1ToV2Catalog(v1Document, { missingKeyStrategy: 'RESERVED_UNSET' });
  assert.equal(unset.ok, true, `${unset.code} ${unset.message}`);
  assert.equal(unset.strategy, 'RESERVED_UNSET');
  assert.equal(unset.addedDefaultKeys.length, 0);
  const v2 = unset.document;
  assert.equal(v2.schemaVersion, 2);
  assert.equal(v2.catalogVersion, 2);
  assert.equal(v2.profile.catalogVersion, 2);
  assert.equal(Object.keys(v2.profile.reservedKeys).length, 56);
  assert.equal(Object.keys(v2.profile.reservedKeyStates).length, 56);
  for (const key of V2_RESERVED_PARAMETER_KEYS) {
    assert.equal(v2.profile.reservedKeys[key], null);
    assert.equal(v2.profile.reservedKeyStates[key], 'RESERVED_UNSET');
    assert.deepEqual(v2.profile.keyStates[key], { state: 'RESERVED', origin: 'UNSET' });
  }
  for (const version of v2.profile.versions) {
    assert.equal(Object.keys(version.parameters).length, 24);
    assert.equal(Object.keys(version.evidenceByParameter).length, 24);
    for (const key of V2_RESERVED_PARAMETER_KEYS) {
      assert.equal(Object.prototype.hasOwnProperty.call(version.parameters, key), false);
      assert.equal(Object.prototype.hasOwnProperty.call(version.evidenceByParameter, key), false);
    }
  }
  assert.equal(v2.aggregates.counts.parameters, 24 * 3);
  assert.equal(v2.aggregates.counts.reservedParameters, 56);
  assert.equal(v2.aggregates.evidence.length, 24);
  assert.equal(v2.aggregates.indicators.length, 24);
  assert.equal(v2.aggregates.evidence.some((row) => V2_RESERVED_PARAMETER_KEYS.includes(row.key)), false);
  assert.equal(v2.aggregates.indicators.some((row) => V2_RESERVED_PARAMETER_KEYS.includes(row.id)), false);
  assertCanonicalEqual(rollbackProfileV2ToV1(v2).document, v1Document, 'RESERVED_UNSET rollback exact');
  assert.equal(canonicalJSON(v1Document), v1Text);

  // Explicit partial verified catalog defaults open only the listed key.
  const partial = migrateProfileDocumentV1ToV2Catalog(v1Document, {
    strategy: 'RESERVED_UNSET',
    v2CatalogDefaults: {
      overtake_speed_bonus: { value: 2, unit: 'm/s' },
    },
  });
  assert.equal(partial.ok, true, `${partial.code} ${partial.message}`);
  assert.equal(partial.strategy, 'RESERVED_UNSET');
  assert.deepEqual(partial.addedDefaultKeys, ['overtake_speed_bonus']);
  assert.equal(partial.document.profile.reservedKeys.overtake_speed_bonus, undefined);
  assert.equal(Object.keys(partial.document.profile.reservedKeys).length, 55);
  assert.deepEqual(partial.document.profile.keyStates.overtake_speed_bonus, {
    state: 'DEFAULT_ONLY',
    origin: 'DEFAULT',
  });
  for (const version of partial.document.profile.versions) {
    assert.equal(Object.keys(version.parameters).length, 25);
    assert.equal(version.parameters.overtake_speed_bonus, 2);
    assert.equal(version.evidenceByParameter.overtake_speed_bonus.origin, 'DEFAULT');
    assert.equal(version.evidenceByParameter.overtake_speed_bonus.reason, 'CATALOG_DEFAULT');
    assert.equal(version.evidenceByParameter.overtake_speed_bonus.evidence, null);
  }
  assert.equal(partial.document.aggregates.counts.parameters, 25 * 3);
  assert.equal(partial.document.aggregates.counts.reservedParameters, 55);
  assert.equal(partial.document.aggregates.evidence.length, 25);
  assertCanonicalEqual(rollbackProfileV2ToV1(partial.document).document, v1Document, 'partial default rollback exact');
});

test('migration refuses unknown keys, wrong units, invented defaults and corrupted V1 input with closed codes', () => {
  const { document: v1Document } = createV1Document();

  const unknownDefault = migrateProfileDocumentV1ToV2Catalog(v1Document, {
    strategy: 'RESERVED_UNSET',
    v2CatalogDefaults: { not_a_parameter: { value: 1, unit: 'm/s' } },
  });
  assert.equal(unknownDefault.ok, false);
  assert.equal(unknownDefault.code, 'UNKNOWN_PARAMETER');

  const nonReservedDefault = migrateProfileDocumentV1ToV2Catalog(v1Document, {
    strategy: 'RESERVED_UNSET',
    v2CatalogDefaults: { speed_delta_urban: { value: 0, unit: 'm/s' } },
  });
  assert.equal(nonReservedDefault.ok, false);
  assert.equal(nonReservedDefault.code, 'INVALID_PROFILE');
  assert.equal(nonReservedDefault.reason, 'DEFAULT_KEY_NOT_RESERVED');

  const wrongUnitDefault = migrateProfileDocumentV1ToV2Catalog(v1Document, {
    strategy: 'RESERVED_UNSET',
    v2CatalogDefaults: { overtake_speed_bonus: { value: 2, unit: 'km/h' } },
  });
  assert.equal(wrongUnitDefault.ok, false);
  assert.equal(wrongUnitDefault.code, 'UNIT_MISMATCH');
  assert.equal(wrongUnitDefault.details.expected, 'm/s');

  const wrongValue = migrateProfileDocumentV1ToV2Catalog(v1Document, {
    strategy: 'RESERVED_UNSET',
    v2CatalogDefaults: { overtake_speed_bonus: { value: 3, unit: 'm/s' } },
  });
  assert.equal(wrongValue.ok, false);
  assert.equal(wrongValue.code, 'INVALID_PROFILE');
  assert.equal(wrongValue.reason, 'CATALOG_DEFAULT_MISMATCH');

  const outOfRange = migrateProfileDocumentV1ToV2Catalog(v1Document, {
    strategy: 'RESERVED_UNSET',
    v2CatalogDefaults: { overtake_speed_bonus: { value: 99, unit: 'm/s' } },
  });
  assert.equal(outOfRange.ok, false);
  assert.equal(outOfRange.code, 'VALUE_OUT_OF_RANGE');

  const badStrategy = migrateProfileDocumentV1ToV2Catalog(v1Document, { strategy: 'REWRITE' });
  assert.equal(badStrategy.ok, false);
  assert.equal(badStrategy.code, PROFILE_TRANSFER_CODES.MIGRATION_OPTIONS_INVALID);
  const conflictStrategy = migrateProfileDocumentV1ToV2Catalog(v1Document, {
    strategy: 'CATALOG_DEFAULTS',
    missingKeyStrategy: 'RESERVED_UNSET',
  });
  assert.equal(conflictStrategy.code, PROFILE_TRANSFER_CODES.MIGRATION_OPTIONS_INVALID);
  const unknownOption = migrateProfileDocumentV1ToV2Catalog(v1Document, { unexpected: true });
  assert.equal(unknownOption.code, PROFILE_TRANSFER_CODES.MIGRATION_OPTIONS_INVALID);
  const badCatalogOption = migrateProfileDocumentV1ToV2Catalog(v1Document, { catalogVersion: 3 });
  assert.equal(badCatalogOption.code, PROFILE_TRANSFER_CODES.MIGRATION_OPTIONS_INVALID);

  // Corrupted V1 source: unknown parameter key and evidence unit mismatch.
  const unknownSource = resealV1VersionInDoc(v1Document, 0, (content) => {
    content.parameters.not_a_parameter = 1;
  });
  const unknownResult = migrateProfileDocumentV1ToV2Catalog(unknownSource);
  assert.equal(unknownResult.ok, false);
  assert.equal(unknownResult.code, 'UNKNOWN_PARAMETER');

  const wrongUnitSource = resealV1VersionInDoc(v1Document, 0, (content) => {
    content.evidenceByParameter.speed_delta_urban.unit = 'km/h';
  });
  const wrongUnitResult = migrateProfileDocumentV1ToV2Catalog(wrongUnitSource);
  assert.equal(wrongUnitResult.ok, false);
  assert.equal(wrongUnitResult.code, 'UNIT_MISMATCH');

  const badChecksumSource = clone(v1Document);
  badChecksumSource.checksum = '0'.repeat(64);
  const badChecksumResult = migrateProfileDocumentV1ToV2Catalog(badChecksumSource);
  assert.equal(badChecksumResult.ok, false);
  assert.equal(badChecksumResult.code, 'CHECKSUM_MISMATCH');

  const v2Doc = migrateProfileDocumentV1ToV2Catalog(v1Document).document;
  const alreadyV2 = migrateProfileDocumentV1ToV2Catalog(v2Doc);
  assert.equal(alreadyV2.ok, false);
  assert.equal(alreadyV2.code, 'SCHEMA_TOO_NEW');
});

/* -------------------------------------------------------------------------- */
/* Exact rollback and refusal of post-migration edits                         */
/* -------------------------------------------------------------------------- */

test('rollback restores exact V1 for both strategies and refuses post-migration edits robustly', () => {
  const { document: v1Document } = createV1Document();
  const v1Text = canonicalJSON(v1Document);
  const migratedDefault = migrateProfileDocumentV1ToV2Catalog(v1Document);
  const migratedUnset = migrateProfileDocumentV1ToV2Catalog(v1Document, { strategy: 'RESERVED_UNSET' });
  assert.equal(migratedDefault.ok, true);
  assert.equal(migratedUnset.ok, true);

  for (const migrated of [migratedDefault, migratedUnset]) {
    const rolled = rollbackProfileV2ToV1(migrated.document);
    assert.equal(rolled.ok, true, `${rolled.code} ${rolled.message}`);
    assert.equal(rolled.status, 'ROLLED_BACK');
    assert.equal(rolled.restored, true);
    assert.equal(rolled.checksum, v1Document.checksum);
    assert.equal(rolled.schemaVersion, 1);
    assert.equal(canonicalJSON(rolled.document), v1Text);
    assertCanonicalEqual(rolled.document, v1Document, 'exact V1 rollback');
    assertFrozenDeep(rolled);
  }

  // Post-migration edits (even validly re-sealed) are not representable in V1.
  for (const migrated of [migratedDefault, migratedUnset]) {
    const editedKey = resealV2VersionInDoc(migrated.document, 0, (content) => {
      const targetKey = migratedDefault === migrated ? 'overtake_speed_bonus' : 'speed_delta_urban';
      content.parameters[targetKey] = migratedDefault === migrated ? 3 : 4;
    });
    const refusedEdit = rollbackProfileV2ToV1(editedKey);
    assert.equal(refusedEdit.ok, false);
    assert.equal(refusedEdit.code, 'MIGRATION_NOT_REPRESENTABLE');
    assert.equal(refusedEdit.reason, 'POST_MIGRATION_EDIT');
  }

  const extraProfileField = clone(migratedDefault.document);
  extraProfileField.profile.extra = true;
  const extraRefused = rollbackProfileV2ToV1(resealDoc(extraProfileField));
  assert.equal(extraRefused.code, 'MIGRATION_NOT_REPRESENTABLE');

  const editedAggregate = clone(migratedDefault.document);
  editedAggregate.aggregates.counts.parameters = 1;
  assert.equal(rollbackProfileV2ToV1(resealDoc(editedAggregate)).code, 'MIGRATION_NOT_REPRESENTABLE');

  const migratedPartial = migrateProfileDocumentV1ToV2Catalog(v1Document, {
    strategy: 'RESERVED_UNSET',
    v2CatalogDefaults: { overtake_speed_bonus: { value: 2, unit: 'm/s' } },
  });
  assert.equal(migratedPartial.ok, true);
  const editedMigratedFrom = clone(migratedPartial.document);
  editedMigratedFrom.migratedFrom.v2CatalogDefaults.overtake_speed_bonus.value = 3;
  assert.equal(rollbackProfileV2ToV1(resealDoc(editedMigratedFrom)).code, 'MIGRATION_NOT_REPRESENTABLE');

  const badStrategyMetadata = clone(migratedDefault.document);
  badStrategyMetadata.migratedFrom.strategy = 'REWRITE';
  const badStrategyRollback = rollbackProfileV2ToV1(resealDoc(badStrategyMetadata));
  assert.equal(badStrategyRollback.code, 'MIGRATION_NOT_REPRESENTABLE');
  assert.equal(badStrategyRollback.reason, 'INVALID_MIGRATION_OPTIONS');

  const tamperedV2Checksum = clone(migratedDefault.document);
  tamperedV2Checksum.checksum = '0'.repeat(64);
  const checksumRefused = rollbackProfileV2ToV1(tamperedV2Checksum);
  assert.equal(checksumRefused.code, 'MIGRATION_NOT_REPRESENTABLE');
  assert.equal(checksumRefused.reason, 'CHECKSUM_MISMATCH');

  const tamperedV1Embedded = clone(migratedDefault.document);
  tamperedV1Embedded.migratedFrom.document.createdAt = '2026-12-20T00:00:00.000Z';
  const embeddedRefused = rollbackProfileV2ToV1(resealDoc(tamperedV1Embedded));
  assert.equal(embeddedRefused.code, 'MIGRATION_NOT_REPRESENTABLE');

  // Newer/unsupported schema, catalog and integrity headers refuse before values.
  const tooNewSchema = clone(migratedDefault.document);
  tooNewSchema.schemaVersion = 3;
  assert.equal(rollbackProfileV2ToV1(tooNewSchema).code, 'SCHEMA_TOO_NEW');

  const tooNewCatalog = clone(migratedDefault.document);
  tooNewCatalog.catalogVersion = 3;
  tooNewCatalog.profile.catalogVersion = 3;
  assert.equal(rollbackProfileV2ToV1(tooNewCatalog).code, 'CATALOG_TOO_NEW');

  const tooNewProfileCatalog = clone(migratedDefault.document);
  tooNewProfileCatalog.profile.catalogVersion = 99;
  assert.equal(rollbackProfileV2ToV1(tooNewProfileCatalog).code, 'CATALOG_TOO_NEW');

  const unsupportedCatalog = clone(migratedDefault.document);
  unsupportedCatalog.catalogVersion = 'v3-experimental';
  unsupportedCatalog.profile.catalogVersion = 'v3-experimental';
  assert.equal(rollbackProfileV2ToV1(unsupportedCatalog).code, 'CATALOG_UNSUPPORTED');

  const inconsistentCatalog = clone(migratedDefault.document);
  inconsistentCatalog.profile.catalogVersion = 1;
  assert.equal(rollbackProfileV2ToV1(inconsistentCatalog).code, 'CATALOG_UNSUPPORTED');

  const catalogMismatchMetadata = clone(migratedDefault.document);
  catalogMismatchMetadata.migratedFrom.targetCatalogVersion = 3;
  const targetMismatch = rollbackProfileV2ToV1(resealDoc(catalogMismatchMetadata));
  assert.equal(targetMismatch.code, 'MIGRATION_NOT_REPRESENTABLE');
  assert.equal(targetMismatch.reason, 'MIGRATION_TARGET_MISMATCH');

  const unsupportedIntegrity = clone(migratedDefault.document);
  unsupportedIntegrity.integrityVersion = 2;
  assert.equal(rollbackProfileV2ToV1(unsupportedIntegrity).code, 'UNSUPPORTED_INTEGRITY');

  const wrongUnits = clone(migratedDefault.document);
  wrongUnits.units = 'imperial';
  assert.equal(rollbackProfileV2ToV1(wrongUnits).code, 'UNIT_MISMATCH');

  const missingMigrationMeta = clone(migratedDefault.document);
  delete missingMigrationMeta.migratedFrom.migrationVersion;
  const missingMetaResult = rollbackProfileV2ToV1(resealDoc(missingMigrationMeta));
  assert.equal(missingMetaResult.code, 'MIGRATION_NOT_REPRESENTABLE');
  assert.equal(missingMetaResult.reason, 'MIGRATED_FROM_MIGRATION_MISSING');

  assert.equal(rollbackProfileV2ToV1(null).code, 'MIGRATION_NOT_REPRESENTABLE');
  assert.equal(rollbackProfileV2ToV1(v1Document).code, 'INVALID_PROFILE');

  // Legacy PBI 343 schema-2/catalog-1 documents still roll back exactly.
  const legacy = migrateProfileDocumentV1ToV2(v1Document);
  assert.equal(legacy.ok, true);
  assert.equal(legacy.catalogVersion, 1);
  const legacyRolled = rollbackProfileV2ToV1(legacy.document);
  assert.equal(legacyRolled.ok, true);
  assert.equal(legacyRolled.checksum, v1Document.checksum);
  assert.equal(canonicalJSON(legacyRolled.document), v1Text);
});

/* -------------------------------------------------------------------------- */
/* Atomic persisted migration and failure recovery                            */
/* -------------------------------------------------------------------------- */

async function openRepositoryForMigration() {
  const adapter = createMemoryStorageAdapter();
  const repository = createPersistenceRepository({ adapter });
  const opened = await repository.open();
  assert.equal(opened.ok, true, `open failed: ${opened.code}`);
  const claimed = await repository.claim();
  assert.equal(claimed.ok, true, `claim failed: ${claimed.code}`);
  return { adapter, repository };
}

test('failed atomic migration leaves source byte-identical with zero writes; retry recovers idempotently', async () => {
  const { document: v1Document, chain } = createV1Document();
  const v1Text = canonicalJSON(v1Document);
  const { repository } = await openRepositoryForMigration();
  const service = createProfilePersistence({ repository, engineVersion: ENGINE });
  const imported = await service.importProfileVersions({
    profileId: PROFILE_ID,
    versions: chain.versions,
  });
  assert.equal(imported.status, 'COMMITTED', `${imported.code} ${imported.reason}`);
  const profilesBefore = canonicalJSON(await repository.getAll('profiles'));
  const activationsBefore = canonicalJSON(await repository.getAll('profileActivations'));
  const sourceTextBefore = canonicalJSON(v1Document);
  const targetKey = `profile-v2-migration:${PROFILE_ID}`;

  // Validation failure never calls the port.
  let portCalls = 0;
  const spyPort = {
    async runTransaction() {
      portCalls += 1;
      throw new Error('should not be called');
    },
  };
  const invalidOption = await commitProfileDocumentV1ToV2Migration(v1Document, {
    transactionPort: spyPort,
    strategy: 'REWRITE',
  });
  assert.equal(invalidOption.ok, false);
  assert.equal(invalidOption.code, 'MIGRATION_OPTIONS_INVALID');
  assert.equal(portCalls, 0);

  const missingPort = await commitProfileDocumentV1ToV2Migration(v1Document, {});
  assert.equal(missingPort.ok, false);
  assert.equal(missingPort.code, 'MIGRATION_OPTIONS_INVALID');
  assert.equal(missingPort.reason, 'TRANSACTION_PORT_REQUIRED');

  const wrongStore = await commitProfileDocumentV1ToV2Migration(v1Document, {
    repository,
    targetStore: 'profiles',
  });
  assert.equal(wrongStore.ok, false);
  assert.equal(wrongStore.code, 'MIGRATION_OPTIONS_INVALID');
  assert.equal(wrongStore.reason, 'TARGET_STORE_UNSUPPORTED');

  // Injected pre-commit crash rolls back the single meta write.
  const failed = await commitProfileDocumentV1ToV2Migration(v1Document, {
    repository,
    writeOptions: { crashAt: 'beforeCommit' },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'MIGRATION_FAILED');
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.details.causeCode, 'CRASH_BEFORE_COMMIT');
  assert.equal(failed.details.rolledBack, true);
  assert.equal(failed.rolledBack, true);
  assert.equal(failed.sourceUntouched, true);
  assert.equal(failed.sourceUnchanged, true);
  assert.equal(failed.rowsWritten, 0);
  assert.equal(failed.retryable, true);
  assert.equal(failed.committed, false);
  assert.equal(await repository.get('meta', targetKey), undefined);
  assert.equal(profilesBefore, canonicalJSON(await repository.getAll('profiles')));
  assert.equal(activationsBefore, canonicalJSON(await repository.getAll('profileActivations')));
  assert.equal(sourceTextBefore, canonicalJSON(v1Document));
  assert.equal(v1Text, canonicalJSON(v1Document));

  // Retry the identical request: succeeds, writes one row, keeps V1 rows untouched.
  const retried = await migrateProfileDocumentV1ToV2Atomic(v1Document, { repository });
  assert.equal(retried.ok, true, `${retried.code} ${retried.message}`);
  assert.equal(retried.status, 'MIGRATED');
  assert.equal(retried.schemaVersion, 2);
  assert.equal(retried.catalogVersion, 2);
  assert.equal(retried.rowsWritten, 1);
  assert.equal(retried.deduplicated, false);
  assert.equal(retried.sourceUntouched, true);
  assert.equal(retried.sourceChecksum, v1Document.checksum);
  assert.equal(retried.targetKey, targetKey);
  assert.equal(retried.document.checksum, retried.checksum);
  assert.equal(profilesBefore, canonicalJSON(await repository.getAll('profiles')));
  assert.equal(activationsBefore, canonicalJSON(await repository.getAll('profileActivations')));
  assert.equal(sourceTextBefore, canonicalJSON(v1Document));

  const row = await repository.get('meta', targetKey);
  assert.ok(row);
  assert.equal(row.key, targetKey);
  assert.equal(row.kind, 'profile-v2-migration');
  assert.equal(row.profileId, PROFILE_ID);
  assert.equal(row.sourceSchemaVersion, 1);
  assert.equal(row.sourceCatalogVersion, 1);
  assert.equal(row.sourceChecksum, v1Document.checksum);
  assert.equal(row.targetSchemaVersion, 2);
  assert.equal(row.targetCatalogVersion, 2);
  assert.equal(row.targetChecksum, retried.checksum);
  assert.equal(row.strategy, 'CATALOG_DEFAULTS');
  assertCanonicalEqual(row.migratedDocument, retried.document, 'stored migrated document');
  assertCanonicalEqual(row.migratedDocument.migratedFrom.document, v1Document, 'stored V1 source in migratedFrom');
  assertCanonicalEqual(rollbackProfileV2ToV1(row.migratedDocument).document, v1Document, 'stored document rollback exact');
  const rowBefore = canonicalJSON(row);

  // Repeating the same migration is idempotent: no second write, same row.
  const again = await commitProfileDocumentV1ToV2Migration(v1Document, { repository });
  assert.equal(again.ok, true);
  assert.equal(again.status, 'MIGRATED');
  assert.equal(again.deduplicated, true);
  assert.equal(again.rowsWritten, 0);
  assert.equal(rowBefore, canonicalJSON(await repository.get('meta', targetKey)));
  assert.equal(profilesBefore, canonicalJSON(await repository.getAll('profiles')));

  // A different source document targeting the same key conflicts without overwrite.
  const { document: otherDocument } = createV1Document({ baseUrban: 1 });
  const conflict = await commitProfileDocumentV1ToV2Migration(otherDocument, { repository });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'MIGRATION_FAILED');
  assert.equal(conflict.rowsWritten, 0);
  assert.equal(conflict.sourceUntouched, true);
  assert.equal(rowBefore, canonicalJSON(await repository.get('meta', targetKey)));
  assert.equal(profilesBefore, canonicalJSON(await repository.getAll('profiles')));
  assert.equal(sourceTextBefore, canonicalJSON(v1Document));

  // Target conflict via a pre-existing foreign row is also refused with zero writes.
  const customKey = 'profile-v2-migration:custom';
  assert.equal((await repository.put('meta', { key: customKey, kind: 'foreign', value: 1 })).status, 'COMMITTED');
  const foreignBefore = canonicalJSON(await repository.get('meta', customKey));
  const foreignConflict = await commitProfileDocumentV1ToV2Migration(v1Document, {
    repository,
    targetKey: customKey,
  });
  assert.equal(foreignConflict.ok, false);
  assert.equal(foreignConflict.code, 'MIGRATION_FAILED');
  assert.equal(foreignConflict.rowsWritten, 0);
  assert.equal(foreignBefore, canonicalJSON(await repository.get('meta', customKey)));
  assert.equal(profilesBefore, canonicalJSON(await repository.getAll('profiles')));
});

/* -------------------------------------------------------------------------- */
/* Estimation boundary, purity and deterministic behavior                     */
/* -------------------------------------------------------------------------- */

test('R keys are not estimable, V1 estimators remain 24-key only, and wrong units/unknown keys are refused', () => {
  assert.equal(ESTIMATORS_VERSION, '295-estimators-v1');
  assert.equal(listEstimators().length, 24);
  assert.deepEqual(listEstimators().map((entry) => entry.key), [...V1_PARAMETER_KEYS]);
  assert.deepEqual(Object.keys(ESTIMATORS), [...V1_PARAMETER_KEYS]);
  assert.equal(Object.keys(ESTIMATORS).some((key) => V2_RESERVED_PARAMETER_KEYS.includes(key)), false);

  assert.deepEqual(V2_ESTIMATION_BOUNDARY.v1EstimatorKeys, V2_INITIAL_PARAMETER_KEYS);
  assert.deepEqual(V2_ESTIMATION_BOUNDARY.estimableKeys, []);
  assert.deepEqual(V2_ESTIMATION_BOUNDARY.reservedKeys, V2_RESERVED_PARAMETER_KEYS);
  assert.equal(V2_ESTIMATION_BOUNDARY.v2EstimatorsImplemented, false);
  assert.equal(V2_ESTIMATION_BOUNDARY.reservedDefaultsUsedAsEvidence, false);
  assert.equal(V2_ESTIMATION_BOUNDARY.reservedDefaultsUsedByPhysics, false);

  for (const key of V2_RESERVED_PARAMETER_KEYS) {
    const boundary = getV2EstimationBoundary(key, { unit: getParameterV2(key).unit });
    assert.equal(boundary.ok, false);
    assert.equal(boundary.allowed, false);
    assert.equal(boundary.status, 'REFUSED');
    assert.equal(boundary.reason, 'NOT_IMPLEMENTED');
    assert.equal(boundary.code, 'RESERVED');
    assert.equal(boundary.supportStatus, 'RESERVED');
    assert.equal(boundary.reserved, true);
    assert.equal(boundary.implemented, false);
    assert.equal(boundary.estimable, false);
    assert.equal(boundary.learnable, false);
    assert.equal(boundary.estimator, null);
    assert.equal(boundary.value, null);
    assert.equal(boundary.evidence, null);
    assert.equal(boundary.confidence, null);
    assert.equal(boundary.uncertainty, null);
    assert.equal(boundary.published, false);
    assert.equal(isV2ParameterEstimable(key), false);
    assert.equal(isV2ParameterImplemented(key), false);
  }
  const rWrongUnit = getV2EstimationBoundary('overtake_speed_bonus', { unit: 'km/h' });
  assert.equal(rWrongUnit.ok, false);
  assert.equal(rWrongUnit.reason, 'UNIT_MISMATCH');
  assert.equal(rWrongUnit.expectedUnit, 'm/s');
  const unknownBoundary = getV2EstimationBoundary('not_a_parameter', { unit: 'm/s' });
  assert.equal(unknownBoundary.ok, false);
  assert.equal(unknownBoundary.reason, 'UNKNOWN_PARAMETER');
  assert.equal(getV2EstimationBoundary(null).reason, 'UNKNOWN_PARAMETER');
  const mBoundary = getV2EstimationBoundary('speed_delta_urban', { unit: 'm/s' });
  assert.equal(mBoundary.ok, true);
  assert.equal(mBoundary.status, 'DELEGATE_V1_ESTIMATOR');
  assert.equal(mBoundary.delegate, 'V1_ESTIMATOR');
  assert.equal(mBoundary.estimator, 'src/sim/estimators.js');
  assert.equal(mBoundary.published, false);
  assert.equal(getV2EstimationBoundary('speed_delta_urban', { unit: 'km/h' }).reason, 'UNIT_MISMATCH');

  for (const key of V2_RESERVED_PARAMETER_KEYS) {
    const candidate = estimateKey(key, { facts: [] });
    assert.equal(candidate.status, ESTIMATOR_STATUS.REFUSED, key);
    assert.equal(candidate.reason, ESTIMATOR_REASONS.KEY_EXTENSION_STAGE, key);
    assert.equal(candidate.value, null, key);
    assert.equal(candidate.published, false);
    assert.equal(candidate.mutatesProfile, false);
  }
  const unknownCandidate = estimateKey('not_a_parameter', {});
  assert.equal(unknownCandidate.status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(unknownCandidate.reason, 'KEY_UNKNOWN');
  const refusedBatchR = estimateAll({ overtake_speed_bonus: { facts: [] } });
  assert.equal(refusedBatchR.ok, false);
  assert.equal(refusedBatchR.reason, 'KEY_EXTENSION_STAGE');
  assert.deepEqual(refusedBatchR.candidates, []);
  const refusedBatchUnknown = estimateAll({ not_a_parameter: { facts: [] } });
  assert.equal(refusedBatchUnknown.ok, false);
  assert.equal(refusedBatchUnknown.reason, 'KEY_UNKNOWN');

  // Candidate validation refuses wrong units, unknown keys and all R keys.
  const wrongUnitCandidate = {
    key: 'speed_delta_urban',
    status: 'CANDIDATE',
    unit: 'km/h',
    value: 0,
    evidence: {},
    reason: null,
  };
  assert.equal(validateEstimatorCandidate(wrongUnitCandidate).reason, 'UNIT_MISMATCH');
  assert.equal(validateEstimatorCandidate({ ...wrongUnitCandidate, unit: 'm/s', key: 'not_a_parameter' }).reason, 'KEY_UNKNOWN');
  const rCandidate = {
    key: 'overtake_speed_bonus',
    status: 'CANDIDATE',
    unit: 'm/s',
    value: 2,
    evidence: {},
    reason: null,
  };
  assert.equal(validateEstimatorCandidate(rCandidate).reason, 'KEY_EXTENSION_STAGE');
  const candidatesResult = validateEstimatorCandidates([
    { ...wrongUnitCandidate, unit: 'm/s', value: 0 },
    rCandidate,
  ]);
  assert.equal(candidatesResult.ok, false);
  assert.ok(candidatesResult.reasons.includes('KEY_EXTENSION_STAGE'));

  // The base driver does not read the V2 catalog, and R defaults never
  // appear as fabricated evidence/confidence in migration outputs.
  const { document: v1Document } = createV1Document();
  const migrated = migrateProfileDocumentV1ToV2Catalog(v1Document);
  assert.equal(migrated.ok, true);
  const rDefaults = new Set(V2_RESERVED_PARAMETER_KEYS.map((key) => getParameterV2(key).default));
  assert.ok(rDefaults.size > 0);
  for (const row of migrated.document.aggregates.evidence) {
    if (V2_RESERVED_PARAMETER_KEYS.includes(row.key)) {
      assert.equal(row.state, 'NO_EVIDENCE');
      assert.equal(row.effectiveCount, 0);
      assert.equal(row.quality, null);
      assert.equal(row.uncertainty, null);
      assert.deepEqual(row.sourceSegments, []);
    }
  }
});

test('V2 catalog and migration modules are pure, deterministic and add no duplicate store or registry', async () => {
  const catalogSource = await readFile(new URL('../src/sim/parameters-v2.js', import.meta.url), 'utf8');
  const codeOnly = catalogSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  for (const pattern of [
    /\bDate\b/, /performance\.now/, /Math\.random/, /\bwindow\./,
    /\bglobalThis\.document\b/, /\bdocument\.(?:getElementById|querySelector|createElement|body|addEventListener)\b/,
    /localStorage/, /indexedDB/, /setTimeout/, /setInterval/,
    /createProfileStore/, /createPersistenceRepository/, /createProfilePersistence/,
    /createLiveLearningLoop/,
  ]) {
    assert.equal(pattern.test(codeOnly), false, `parameters-v2 must not use ${pattern}`);
  }
  assert.ok(catalogSource.includes("from './parameters.js'"));
  assert.equal(catalogSource.includes('from \'./driver.js\''), false);

  const driverSource = await readFile(new URL('../src/sim/driver.js', import.meta.url), 'utf8');
  assert.equal(/import\s[^;]*parameters-v2/.test(driverSource), false);
  assert.equal(/import\s[^;]*parameters/.test(driverSource), false);

  const { document: v1Document } = createV1Document();
  const snapshot = assertDeterministic(() => ({
    schema: V2_PARAMETER_SCHEMA,
    catalog: V2_PARAMETER_CATALOG,
    defaults: V2_PARAMETER_DEFAULTS,
    support: V2_PARAMETER_SUPPORT,
    boundary: V2_PARAMETER_BOUNDARY,
    validation: [
      validateParameterValueV2('speed_delta_urban', 0, { unit: 'm/s' }),
      validateParameterValueV2('overtake_speed_bonus', 2, { unit: 'm/s' }),
      validateParameterValueV2('overtake_speed_bonus', 2, { unit: 'km/h' }),
      validateParameterValueV2('not_a_parameter', 1),
      validateCatalogV2(V2_PARAMETER_CATALOG),
      validateV2CatalogCompatibility({ schemaVersion: 2, catalogVersion: 2, units: 'SI' }),
    ],
    migration: migrateProfileDocumentV1ToV2Catalog(v1Document),
    unsetMigration: migrateProfileDocumentV1ToV2Catalog(v1Document, { strategy: 'RESERVED_UNSET' }),
    rollback: rollbackProfileV2ToV1(migrateProfileDocumentV1ToV2Catalog(v1Document).document),
    estimation: getV2EstimationBoundary('overtake_speed_bonus'),
  }));
  assert.equal(snapshot.migration.ok, true);
  assert.equal(snapshot.rollback.ok, true);
  const catalogClone = canonicalClone(V2_PARAMETER_CATALOG);
  assert.equal(canonicalJSON(catalogClone), canonicalJSON(V2_PARAMETER_CATALOG));
  assert.equal(getParameterV2('overtake_speed_bonus'), getParameterV2('overtake_speed_bonus'));
  assert.throws(() => { V2_PARAMETER_CATALOG.catalogVersion = 3; }, TypeError);
  assert.throws(() => { V2_PARAMETER_DEFAULTS.overtake_speed_bonus = 9; }, TypeError);
  assert.throws(() => { V2_PARAMETER_DEFINITIONS.find((d) => d.key === 'overtake_speed_bonus').min = -5; }, TypeError);
});
