/**
 * Deterministic tests for the versioned driving-style parameter registry
 * (PBI 293): 80-key schema, 24 V1 catalog definitions, evidence semantics,
 * safety caps, base physics boundary and closed validation reasons.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  BASE_PHYSICS_BOUNDARY,
  CANONICAL_UNITS,
  EVIDENCE_CHANNELS,
  EVIDENCE_CONTEXTS,
  EVIDENCE_REQUIREMENTS,
  PARAMETER_CAPABILITY_REGISTRY,
  PARAMETER_CATALOG,
  PARAMETER_CATALOG_ERRORS,
  PARAMETER_CATEGORIES,
  PARAMETER_DEFAULTS,
  PARAMETER_DEFINITIONS,
  PARAMETER_REASONS,
  PARAMETER_SCHEMA,
  PARAMETER_SCHEMA_KEYS,
  PARAMETER_STAGES,
  PARAMETER_SUPPORT_STATUS,
  PARAMETER_TICK_HZ,
  RESERVED_PARAMETER_ENTRIES,
  RESERVED_PARAMETER_KEY_COUNT,
  RESERVED_PARAMETER_KEYS,
  SAFETY_CAP_KINDS,
  SAFETY_CAP_RULES,
  SAFETY_CAP_STATUS,
  V1_PARAMETER_KEY_COUNT,
  V1_PARAMETER_KEYS,
  getParameter,
  getParameterSupport,
  getSafetyCaps,
  hasParameter,
  isParameterEstimable,
  isParameterImplemented,
  isReservedParameterKey,
  isV1ParameterKey,
  listParameters,
  validateCatalog,
  validateCatalogCompatibility,
  validateParameterAssignments,
  validateParameterValue,
} from '../src/sim/parameters.js';
import { BASE_VEHICLE_PHYSICS } from '../src/sim/driver.js';
import { assertDeterministic, canonicalJSON } from './helpers/index.mjs';

const EXPECTED_V1 = [
  ['speed_delta_urban', 'speed_pacing', 'm/s', -8, 15, 0],
  ['speed_delta_residential', 'speed_pacing', 'm/s', -8, 12, 0],
  ['curve_lateral_accel', 'speed_pacing', 'm/s²', 0.5, 8, 2.5],
  ['intersection_approach_speed', 'speed_pacing', 'm/s', 1, 20, 6],
  ['desired_acceleration', 'acceleration_braking', 'm/s²', 0.2, 6, 1.5],
  ['comfort_deceleration', 'acceleration_braking', 'm/s²', 0.3, 8, 2],
  ['acceleration_jerk', 'acceleration_braking', 'm/s³', 0.2, 15, 2],
  ['brake_reaction_delay', 'acceleration_braking', 's', 0, 3, 0.5],
  ['following_time_headway', 'following_distances', 's', 0.2, 5, 1.8],
  ['following_min_gap', 'following_distances', 'm', 0.2, 15, 3],
  ['queue_standstill_gap', 'following_distances', 'm', 0.2, 10, 2],
  ['following_speed_gain', 'following_distances', '1/s', 0.1, 2, 0.7],
  ['red_stop_probability', 'traffic_signals', 'probability', 0, 1, 1],
  ['green_start_delay', 'traffic_signals', 's', 0, 4, 0.7],
  ['red_stop_line_offset', 'traffic_signals', 'm', 0, 5, 1],
  ['late_red_brake_threshold', 'traffic_signals', 's', 0.2, 6, 2],
  ['stop_full_probability', 'stop_priority', 'probability', 0, 1, 1],
  ['stop_dwell_time', 'stop_priority', 's', 0, 4, 1],
  ['stop_line_offset', 'stop_priority', 'm', 0, 5, 1],
  ['yield_time_gap', 'stop_priority', 's', 0.2, 8, 3],
  ['lane_change_front_gap', 'lane_change_overtaking', 'm', 0.5, 40, 12],
  ['lane_change_back_gap', 'lane_change_overtaking', 'm', 0.5, 40, 10],
  ['lane_change_speed_gain', 'lane_change_overtaking', 'm/s', 0, 10, 2],
  ['lane_change_cooldown', 'lane_change_overtaking', 's', 0.5, 30, 6],
];

const EXPECTED_EVIDENCE = {
  speed_delta_urban: ['FREE_TRAFFIC_URBAN', 'speed_sample', 1, 10],
  speed_delta_residential: ['FREE_TRAFFIC_RESIDENTIAL', 'speed_sample', 1, 10],
  curve_lateral_accel: ['FREE_TRAFFIC_CURVE', 'acceleration', 3, null],
  intersection_approach_speed: ['FREE_TRAFFIC_APPROACH', 'speed_sample', 3, null],
  desired_acceleration: ['FREE_TRAFFIC', 'acceleration', 3, null],
  comfort_deceleration: ['FREE_TRAFFIC', 'deceleration', 3, null],
  acceleration_jerk: ['FREE_TRAFFIC', 'acceleration', 3, null],
  brake_reaction_delay: ['FREE_TRAFFIC_OBSERVABLE_STIMULUS', 'deceleration', 3, null],
  following_time_headway: ['LEADER_FOLLOWING', 'headway_pair', 3, null],
  following_min_gap: ['LEADER_FOLLOWING', 'headway_pair', 3, null],
  queue_standstill_gap: ['LEADER_QUEUE', 'headway_pair', 3, null],
  following_speed_gain: ['LEADER_FOLLOWING', 'headway_pair', 3, null],
  red_stop_probability: ['RED_ELIGIBLE', 'stop_opportunity_result', 3, null],
  green_start_delay: ['GREEN_UNBLOCKED_DEPARTURE', 'departure_delay', 2, null],
  red_stop_line_offset: ['RED_ELIGIBLE', 'stop_opportunity_result', 3, null],
  late_red_brake_threshold: ['RED_ELIGIBLE', 'deceleration', 3, null],
  stop_full_probability: ['STOP_ELIGIBLE', 'stop_result', 3, null],
  stop_dwell_time: ['STOP_ELIGIBLE', 'stop_result', 3, null],
  stop_line_offset: ['STOP_ELIGIBLE', 'stop_result', 3, null],
  yield_time_gap: ['YIELD_OBSERVED_PRIORITY', 'headway_pair', 3, null],
  lane_change_front_gap: ['LANE_CHANGE_OPTIONAL', 'lane_change_result', 3, null],
  lane_change_back_gap: ['LANE_CHANGE_OPTIONAL', 'lane_change_result', 3, null],
  lane_change_speed_gain: ['LANE_CHANGE_OPTIONAL', 'lane_change_result', 3, null],
  lane_change_cooldown: ['LANE_CHANGE_OPTIONAL', 'measured_tick_gap', 3, null],
};

test('80-key schema is complete with 24 V1 M keys and 56 reserved R slots', () => {
  assert.equal(PARAMETER_SCHEMA.schemaVersion, 1);
  assert.equal(PARAMETER_SCHEMA.catalogVersion, 1);
  assert.equal(PARAMETER_SCHEMA.units, 'SI');
  assert.equal(PARAMETER_SCHEMA.totalKeys, 80);
  assert.equal(PARAMETER_TICK_HZ, 120);
  assert.equal(V1_PARAMETER_KEY_COUNT, 24);
  assert.equal(RESERVED_PARAMETER_KEY_COUNT, 56);
  assert.equal(PARAMETER_CATEGORIES.length, 10);
  assert.equal(PARAMETER_SCHEMA_KEYS.length, 80);
  assert.equal(new Set(PARAMETER_SCHEMA_KEYS).size, 80);

  let slotTotal = 0;
  for (const [index, category] of PARAMETER_CATEGORIES.entries()) {
    assert.equal(category.order, index);
    assert.equal(category.slots.length, 8);
    for (const slot of category.slots) {
      assert.ok(slot.key.length > 0);
      assert.ok(slot.stage === 'M' || slot.stage === 'R');
      slotTotal++;
    }
  }
  assert.equal(slotTotal, 80);

  const mSlots = PARAMETER_CATEGORIES.flatMap((category) => category.slots).filter((slot) => slot.stage === 'M');
  const rSlots = PARAMETER_CATEGORIES.flatMap((category) => category.slots).filter((slot) => slot.stage === 'R');
  assert.equal(mSlots.length, 24);
  assert.equal(rSlots.length, 56);

  assert.equal(PARAMETER_DEFINITIONS.length, 24);
  assert.equal(RESERVED_PARAMETER_ENTRIES.length, 56);
  assert.equal(V1_PARAMETER_KEYS.length, 24);
  assert.equal(RESERVED_PARAMETER_KEYS.length, 56);
  assert.equal(listParameters('M').length, 24);
  assert.equal(listParameters('R').length, 56);
  assert.equal(listParameters().length, 80);
  assert.equal(listParameters('X').length, 0);

  for (const key of V1_PARAMETER_KEYS) {
    assert.ok(PARAMETER_SCHEMA_KEYS.includes(key));
    assert.ok(isV1ParameterKey(key));
    assert.ok(!isReservedParameterKey(key));
  }
  for (const key of RESERVED_PARAMETER_KEYS) {
    assert.ok(PARAMETER_SCHEMA_KEYS.includes(key));
    assert.ok(isReservedParameterKey(key));
    assert.ok(!isV1ParameterKey(key));
  }
  assert.equal(new Set([...V1_PARAMETER_KEYS, ...RESERVED_PARAMETER_KEYS]).size, 80);

  // The schema includes the documented categories 7-10 entirely reserved.
  assert.deepEqual(
    PARAMETER_CATEGORIES.slice(6).map((category) => category.slots.every((slot) => slot.stage === 'R')),
    [true, true, true, true],
  );

  const validated = validateCatalog(PARAMETER_CATALOG);
  assert.equal(validated.ok, true, JSON.stringify(validated.errors));
  assert.deepEqual(validated.errors, []);
  assert.deepEqual(validated.codes, []);
});

test('V1 catalog validates all 24 M keys with documented units, ranges and defaults', () => {
  assert.equal(PARAMETER_DEFINITIONS.length, EXPECTED_V1.length);
  const allowedUnits = new Set(Object.values(CANONICAL_UNITS));

  for (const [index, [key, category, unit, min, max, defaultValue]] of EXPECTED_V1.entries()) {
    const definition = PARAMETER_DEFINITIONS[index];
    assert.equal(definition.key, key);
    assert.equal(definition.category, category);
    assert.equal(definition.unit, unit);
    assert.equal(definition.min, min);
    assert.equal(definition.max, max);
    assert.equal(definition.default, defaultValue);
    assert.equal(definition.stage, 'M');
    assert.equal(definition.initialLearningTarget, true);
    assert.equal(definition.reserved, false);
    assert.equal(definition.implemented, true);
    assert.equal(definition.estimable, false);
    assert.equal(definition.status, PARAMETER_SUPPORT_STATUS.SUPPORTED);
    assert.ok(allowedUnits.has(definition.unit));
    assert.ok(definition.default >= definition.min && definition.default <= definition.max);
    assert.equal(typeof definition.role, 'string');
    assert.ok(definition.role.length > 0);
    assert.ok(Object.isFrozen(definition));
    assert.ok(Object.isFrozen(definition.evidence));
    assert.ok(Object.isFrozen(definition.evidence.requirements));
    assert.ok(Object.isFrozen(definition.safetyCaps));
    assert.equal(PARAMETER_DEFAULTS[key], defaultValue);
    assert.equal(getParameter(key), definition);
    assert.ok(hasParameter(key));
  }
  assert.equal(Object.keys(PARAMETER_DEFAULTS).length, 24);
  assert.deepEqual(Object.keys(PARAMETER_DEFAULTS), [...V1_PARAMETER_KEYS]);

  // Exact bounds are accepted and produce the canonical unit metadata.
  for (const definition of PARAMETER_DEFINITIONS) {
    const atMin = validateParameterValue(definition.key, definition.min, { unit: definition.unit });
    const atMax = validateParameterValue(definition.key, definition.max, { unit: definition.unit });
    assert.equal(atMin.ok, true);
    assert.equal(atMax.ok, true);
    assert.equal(atMin.unit, definition.unit);
    assert.equal(atMin.reason, null);
  }
});

test('every V1 key carries evidence semantics with 120 Hz exposure conversion', () => {
  for (const definition of PARAMETER_DEFINITIONS) {
    const [context, channel, minEpisodes, minDurationSeconds] = EXPECTED_EVIDENCE[definition.key];
    const evidence = definition.evidence;
    assert.equal(evidence.context, context);
    assert.equal(evidence.channel, channel);
    assert.equal(evidence.minEpisodes, minEpisodes);
    assert.equal(evidence.minDurationSeconds, minDurationSeconds);
    if (minDurationSeconds === null) {
      assert.equal(evidence.minExposureTicks, null);
    } else {
      assert.equal(evidence.minExposureTicks, minDurationSeconds * 120);
    }
    assert.ok(Array.isArray(evidence.requirements));
    for (const token of evidence.requirements) {
      assert.ok(Object.values(EVIDENCE_REQUIREMENTS).includes(token));
    }
    assert.ok(Object.values(EVIDENCE_CONTEXTS).includes(evidence.context));
    assert.ok(Object.values(EVIDENCE_CHANNELS).includes(evidence.channel));
  }

  // Spot-check the documented 10 s = 1200 ticks threshold and key requirements.
  const urban = getParameter('speed_delta_urban');
  assert.equal(urban.evidence.minExposureTicks, 1200);
  assert.ok(urban.evidence.requirements.includes(EVIDENCE_REQUIREMENTS.USABLE_FREE_TRAFFIC_PREFIX));
  const curve = getParameter('curve_lateral_accel');
  assert.ok(curve.evidence.requirements.includes(EVIDENCE_REQUIREMENTS.EXCLUDES_CAPABILITY_LIMITED));
  assert.ok(curve.evidence.requirements.includes(EVIDENCE_REQUIREMENTS.KNOWN_CURVE_RADIUS));
  const reaction = getParameter('brake_reaction_delay');
  assert.ok(reaction.evidence.requirements.includes(EVIDENCE_REQUIREMENTS.OBSERVABLE_STIMULUS));
  assert.ok(reaction.evidence.requirements.includes(EVIDENCE_REQUIREMENTS.MEASURED_REACTION_TICKS));
  const stop = getParameter('stop_full_probability');
  assert.ok(stop.evidence.requirements.includes(EVIDENCE_REQUIREMENTS.FREE_TRAFFIC_PREFIX));
  const lane = getParameter('lane_change_cooldown');
  assert.ok(lane.evidence.requirements.includes(EVIDENCE_REQUIREMENTS.MEASURED_TICK_GAPS));
  assert.ok(lane.evidence.requirements.includes(EVIDENCE_REQUIREMENTS.EXCLUDES_ROUTE_REQUIRED));
});

test('reserved extension keys are schema slots without invented values', () => {
  for (const key of RESERVED_PARAMETER_KEYS) {
    const entry = getParameter(key);
    assert.equal(entry.key, key);
    assert.equal(entry.stage, 'R');
    assert.equal(entry.initialLearningTarget, false);
    assert.equal(entry.reserved, true);
    assert.equal(entry.status, 'RESERVED');
    assert.equal(entry.implemented, false);
    assert.equal(entry.estimable, false);
    assert.equal(entry.unit, null);
    assert.equal(entry.min, null);
    assert.equal(entry.max, null);
    assert.equal(entry.default, null);
    assert.equal(entry.role, null);
    assert.equal(entry.evidence, null);
    assert.ok(Object.isFrozen(entry));
    assert.equal(getParameterSupport(key).status, PARAMETER_SUPPORT_STATUS.RESERVED);
  }
  assert.equal(getParameter('speed_delta_arterial').category, 'speed_pacing');
  assert.equal(getParameter('lane_center_offset').category, 'lateral_control_turns');
  assert.equal(PARAMETER_DEFAULTS.speed_delta_arterial, undefined);
  assert.equal(PARAMETER_DEFAULTS.lane_center_offset, undefined);
  assert.equal(getParameter('not_a_parameter'), null);
  assert.equal(hasParameter('not_a_parameter'), false);
  assert.equal(getParameter(null), null);
});

test('catalog and nested structures are deeply frozen', () => {
  assert.ok(Object.isFrozen(PARAMETER_CATALOG));
  assert.ok(Object.isFrozen(PARAMETER_CATALOG.definitions));
  assert.ok(Object.isFrozen(PARAMETER_CATALOG.reserved));
  assert.ok(Object.isFrozen(PARAMETER_CATALOG.categories));
  assert.ok(Object.isFrozen(PARAMETER_CATALOG.safetyCaps));
  assert.ok(Object.isFrozen(PARAMETER_CATALOG.stageCounts));
  assert.ok(Object.isFrozen(PARAMETER_DEFAULTS));
  assert.ok(Object.isFrozen(PARAMETER_CAPABILITY_REGISTRY));
  assert.ok(Object.isFrozen(SAFETY_CAP_RULES));
  for (const rule of SAFETY_CAP_RULES) {
    assert.ok(Object.isFrozen(rule));
    assert.ok(Object.isFrozen(rule.keys));
  }
  assert.throws(() => {
    PARAMETER_CATALOG.catalogVersion = 2;
  }, TypeError);
  assert.throws(() => {
    PARAMETER_DEFAULTS.speed_delta_urban = 10;
  }, TypeError);
  assert.throws(() => {
    PARAMETER_DEFINITIONS[0].min = -100;
  }, TypeError);
  assert.throws(() => {
    PARAMETER_CAPABILITY_REGISTRY.speed_delta_urban = { implemented: true };
  }, TypeError);
});

test('safety ceilings are closed policy metadata and do not alter catalog ranges', () => {
  assert.ok(SAFETY_CAP_RULES.length >= 14);
  const ids = new Set();
  for (const rule of SAFETY_CAP_RULES) {
    assert.ok(!ids.has(rule.id));
    ids.add(rule.id);
    assert.equal(rule.status, SAFETY_CAP_STATUS.PLANNED_POLICY);
    assert.equal(rule.failClosed, true);
    assert.ok(Object.values(SAFETY_CAP_KINDS).includes(rule.kind));
    assert.ok(rule.keys.length > 0);
    for (const key of rule.keys) {
      assert.ok(PARAMETER_SCHEMA_KEYS.includes(key));
      assert.ok(getSafetyCaps(key).includes(rule));
    }
  }
  // All documented ceilings are attached to R keys, never V1 M definitions.
  for (const definition of PARAMETER_DEFINITIONS) {
    assert.equal(definition.safetyCaps.length, 0);
  }

  const capFor = (key, id) => getSafetyCaps(key).find((rule) => rule.id === id);
  assert.equal(capFor('steering_rate_limit', 'STEERING_RATE_LIMIT').kind, 'RATE_LIMIT');
  assert.equal(capFor('steering_rate_limit', 'STEERING_RATE_LIMIT').maxRadPerSecond, 1.5);
  assert.equal(capFor('lane_change_duration', 'LANE_CHANGE_DURATION_MIN').minSeconds, 1);
  assert.equal(capFor('lane_change_duration', 'LANE_CHANGE_DURATION_MIN').minTicks, 120);
  assert.equal(capFor('reverse_recovery_duration', 'REVERSE_RECOVERY_DURATION_MIN').minSeconds, 2.5);
  assert.equal(capFor('reverse_recovery_duration', 'REVERSE_RECOVERY_DURATION_MIN').minTicks, 300);
  assert.equal(capFor('rolling_stop_speed', 'ROLLING_STOP_SPEED_POLICY_MAX').policyMax, 2.5);
  assert.equal(capFor('rolling_stop_speed', 'ROLLING_STOP_SPEED_POLICY_MAX').catalogRangeExtendsTo, 5);
  assert.equal(capFor('blocked_intersection_entry_probability', 'BLOCKED_INTERSECTION_ENTRY_CAP').effectiveMax, 0.5);
  assert.equal(capFor('blocked_intersection_entry_probability', 'BLOCKED_INTERSECTION_ENTRY_CAP').absoluteVeto, 'OCCUPIED_EXIT');
  assert.equal(capFor('red_run_gap_acceptance', 'RED_RUN_GAP_ACCEPTANCE_FLOOR').minEffectiveSeconds, 3);
  assert.equal(capFor('red_run_gap_acceptance', 'RED_RUN_GAP_ACCEPTANCE_FLOOR').unknownGap, 'REFUSE_CROSSING');
  assert.equal(capFor('priority_assertiveness', 'PRIORITY_ASSERTIVENESS_YIELD_FLOOR').effectiveYieldGapFloorSeconds, 3);
  assert.equal(capFor('pickup_stop_precision', 'PICKUP_STOP_PRECISION_FLOOR').minFloor, 0.05);
  assert.equal(capFor('lane_center_offset', 'LANE_CORRIDOR_CLAMP').corridorFormula, 'lane_width / 2 - track / 2 - 0.2');
  assert.ok(getSafetyCaps('corner_cutting_bias').some((rule) => rule.id === 'LANE_CORRIDOR_CLAMP'));
  assert.equal(capFor('lateral_clearance', 'LATERAL_CLEARANCE_FLOOR').floorFormula, 'track + 0.2');
  assert.equal(capFor('pedestrian_clearance', 'PEDESTRIAN_CLEARANCE_FLOOR').floorFormula, 'track + 0.5');
  assert.equal(capFor('turn_entry_speed', 'TURN_ENTRY_SPEED_ADHESION').kind, 'ADHESION_CAP');
  assert.ok(capFor('occupied_acceleration_scale', 'OCCUPIED_SCALES_DEPENDENT_CAP').dependsOn.includes('comfort_deceleration'));
  assert.ok(capFor('occupied_lateral_accel_scale', 'OCCUPIED_SCALES_DEPENDENT_CAP').dependsOn.includes('curve_lateral_accel'));
  assert.equal(capFor('pickup_approach_speed', 'SERVICE_STOP_APPROACH_AND_DEPARTURE').departureSpeedBelowMps, 0.3);
  assert.equal(getSafetyCaps('speed_delta_urban').length, 0);
  assert.equal(getSafetyCaps('not_a_parameter').length, 0);
  assert.ok(Object.isFrozen(getSafetyCaps('not_a_parameter')));

  // Catalog defaults/ranges are untouched by policy ceilings.
  assert.equal(PARAMETER_DEFINITIONS.length, 24);
  assert.equal(PARAMETER_DEFAULTS.rolling_stop_speed, undefined);
  assert.equal(getParameter('rolling_stop_speed').min, null);
  assert.equal(getParameter('rolling_stop_speed').max, null);
});

test('base Akari R and Kai GT physics constants stay in driver.js, separate from style keys', () => {
  assert.equal(BASE_PHYSICS_BOUNDARY.source, 'src/sim/driver.js');
  assert.equal(BASE_PHYSICS_BOUNDARY.styleCatalog, false);
  assert.deepEqual(BASE_PHYSICS_BOUNDARY.styleParameterKeys, []);
  assert.ok(Object.isFrozen(BASE_PHYSICS_BOUNDARY));
  assert.ok(Object.isFrozen(BASE_PHYSICS_BOUNDARY.vehicles));
  assert.ok(Object.isFrozen(BASE_PHYSICS_BOUNDARY.constants));

  const expected = [
    {
      index: 0, id: 'akari-r', name: 'Akari R',
      constants: {
        mass: 1455, wheelbase: 2.72, front: 0.445, height: 0.462, inertia: 1.58,
        radius: 0.346, final: 3.73, gears: [3.16, 3.24, 2.22, 1.63, 1.29, 1.04, 0.87, 0.74],
        idle: 990, shift: 8100, red: 8400, torque: 695, efficiency: 0.896, cda: 0.656,
        traction: 0.735, grip: 1.39, damping: 1, steer: 0.586, shiftTime: 0.096,
      },
    },
    {
      index: 1, id: 'kai-gt', name: 'Kai GT',
      constants: {
        mass: 1525, wheelbase: 2.64, front: 0.532, height: 0.51, inertia: 1.69,
        radius: 0.335, final: 3.83, gears: [3.3, 3.13, 2.11, 1.55, 1.21, 0.97, 0.806],
        idle: 895, shift: 7370, red: 7700, torque: 544, efficiency: 0.874, cda: 0.711,
        traction: 0.636, grip: 1.322, damping: 0.92, steer: 0.625, shiftTime: 0.151,
      },
    },
  ];
  assert.equal(BASE_PHYSICS_BOUNDARY.vehicles.length, 2);
  for (const [index, vehicle] of BASE_PHYSICS_BOUNDARY.vehicles.entries()) {
    const match = expected[index];
    assert.equal(vehicle.index, match.index);
    assert.equal(vehicle.id, match.id);
    assert.equal(vehicle.name, match.name);
    assert.deepEqual(vehicle.constants, match.constants);
    assert.equal(vehicle.constants, BASE_VEHICLE_PHYSICS[index].spec);
    assert.ok(Object.isFrozen(vehicle.constants));
    assert.ok(Object.isFrozen(vehicle.constants.gears));
  }
  assert.deepEqual(
    Object.keys(BASE_PHYSICS_BOUNDARY.constants).sort(),
    Object.keys(expected[0].constants).sort(),
  );

  // No physical constant name becomes a catalog key; no numeric value is copied
  // into a style definition and driver.js does not import the catalog.
  const styleKeys = new Set(PARAMETER_SCHEMA_KEYS);
  for (const constantName of Object.keys(BASE_PHYSICS_BOUNDARY.constants)) {
    assert.ok(!styleKeys.has(constantName), `${constantName} must not be a style key`);
  }
  assert.ok(!Object.values(PARAMETER_DEFAULTS).some((value) => value === 1455 || value === 1525));
  const driverSource = readFileSync(fileURLToPath(new URL('../src/sim/driver.js', import.meta.url)), 'utf8');
  assert.ok(!/import\s[^;]*parameters/.test(driverSource));
  assert.ok(driverSource.includes('BASE_VEHICLE_PHYSICS'));
  assert.ok(driverSource.includes('mass:1455'));
  assert.ok(driverSource.includes('mass:1525'));
});

test('value validation refuses unknown keys, reserved keys, non-finite and out-of-range values with closed reasons', () => {
  const reasons = new Set(Object.values(PARAMETER_REASONS));

  const unknown = validateParameterValue('unknown_key', 1);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, PARAMETER_REASONS.KEY_UNKNOWN);
  assert.ok(reasons.has(unknown.reason));

  const badKeyType = validateParameterValue(42, 1);
  assert.equal(badKeyType.reason, PARAMETER_REASONS.KEY_UNKNOWN);
  assert.equal(badKeyType.key, null);

  for (const reservedKey of ['speed_delta_arterial', 'lane_center_offset', 'steering_rate_limit']) {
    const reserved = validateParameterValue(reservedKey, 0);
    assert.equal(reserved.ok, false);
    assert.equal(reserved.reason, PARAMETER_REASONS.KEY_EXTENSION_STAGE);
    assert.ok(reasons.has(reserved.reason));
  }
  // Stage check happens before value checks, like the candidate validator.
  assert.equal(validateParameterValue('rolling_stop_speed', Number.NaN).reason, 'KEY_EXTENSION_STAGE');

  const urban = getParameter('speed_delta_urban');
  for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '0', null, undefined, {}, true]) {
    const result = validateParameterValue('speed_delta_urban', nonFinite);
    assert.equal(result.ok, false);
    assert.equal(result.reason, PARAMETER_REASONS.VALUE_NOT_FINITE);
    assert.ok(reasons.has(result.reason));
  }

  const low = validateParameterValue('speed_delta_urban', urban.min - 0.0001);
  assert.equal(low.ok, false);
  assert.equal(low.reason, PARAMETER_REASONS.VALUE_OUT_OF_RANGE);
  assert.equal(low.min, urban.min);
  assert.equal(low.max, urban.max);
  const high = validateParameterValue('speed_delta_urban', urban.max + 0.0001);
  assert.equal(high.ok, false);
  assert.equal(high.reason, PARAMETER_REASONS.VALUE_OUT_OF_RANGE);
  assert.equal(validateParameterValue('brake_reaction_delay', -0.01).reason, 'VALUE_OUT_OF_RANGE');
  assert.equal(validateParameterValue('following_time_headway', 5.01).reason, 'VALUE_OUT_OF_RANGE');

  // Unknown key wins over non-finite; unit is checked before finiteness.
  assert.equal(validateParameterValue('unknown_key', Number.NaN).reason, 'KEY_UNKNOWN');
  assert.equal(validateParameterValue('speed_delta_urban', 0, { unit: 'km/h' }).reason, 'UNIT_MISMATCH');
  assert.equal(validateParameterValue('speed_delta_urban', 0, { requireUnit: true }).reason, 'UNIT_MISMATCH');
  assert.equal(validateParameterValue('speed_delta_urban', 0, { unit: 'm/s' }).ok, true);
  assert.equal(validateParameterValue('speed_delta_urban', 0, { unit: 'm/s', requireUnit: true }).ok, true);

  const good = validateParameterValue('speed_delta_urban', 0, { unit: 'm/s' });
  assert.equal(good.ok, true);
  assert.equal(good.reason, null);
  assert.equal(good.key, 'speed_delta_urban');
  assert.equal(good.value, 0);
  assert.equal(good.unit, 'm/s');
  assert.equal(good.stage, 'M');
  assert.ok(Object.isFrozen(good));
  assert.ok(Object.isFrozen(low));
});

test('assignment validation is atomic and returns closed reasons', () => {
  const ok = validateParameterAssignments([
    { key: 'speed_delta_urban', value: 1, unit: 'm/s' },
    { key: 'comfort_deceleration', value: 2.5, unit: 'm/s²' },
  ]);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.reasons, []);
  assert.equal(ok.accepted.length, 2);
  assert.deepEqual(ok.accepted[1], { key: 'comfort_deceleration', value: 2.5, unit: 'm/s²' });
  assert.ok(Object.isFrozen(ok));

  const empty = validateParameterAssignments([]);
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.reasons, ['ENTRIES_EMPTY']);
  assert.deepEqual(empty.accepted, []);
  assert.equal(validateParameterAssignments(null).reasons[0], 'ENTRIES_EMPTY');

  const duplicate = validateParameterAssignments([
    { key: 'speed_delta_urban', value: 1 },
    { key: 'speed_delta_urban', value: 2 },
  ]);
  assert.equal(duplicate.ok, false);
  assert.deepEqual(duplicate.reasons, ['DUPLICATE_KEY']);
  assert.deepEqual(duplicate.accepted, []);

  const mixed = validateParameterAssignments([
    { key: 'speed_delta_urban', value: 1, unit: 'm/s' },
    { key: 'speed_delta_urban', value: 999, unit: 'm/s' },
    { key: 'red_stop_probability', value: Number.NaN, unit: 'probability' },
    { key: 'lane_center_offset', value: 0, unit: 'm' },
  ]);
  assert.equal(mixed.ok, false);
  assert.deepEqual(mixed.accepted, []);
  for (const reason of ['DUPLICATE_KEY', 'VALUE_OUT_OF_RANGE', 'VALUE_NOT_FINITE', 'KEY_EXTENSION_STAGE']) {
    assert.ok(mixed.reasons.includes(reason), `missing ${reason}`);
  }

  const unitMismatch = validateParameterAssignments([
    { key: 'follow_time_headway', value: 1, unit: 's' },
    { key: 'following_time_headway', value: 1, unit: 'm' },
  ]);
  assert.equal(unitMismatch.ok, false);
  assert.ok(unitMismatch.reasons.includes('KEY_UNKNOWN'));
  assert.ok(unitMismatch.reasons.includes('UNIT_MISMATCH'));

  const malformed = validateParameterAssignments([null, 'x']);
  assert.equal(malformed.ok, false);
  assert.deepEqual(malformed.reasons, ['ENTRY_INVALID']);

  const requireUnits = validateParameterAssignments([{ key: 'speed_delta_urban', value: 0 }], { requireUnit: true });
  assert.equal(requireUnits.ok, false);
  assert.deepEqual(requireUnits.reasons, ['UNIT_MISMATCH']);
});

test('catalog version compatibility refuses newer, unknown and non-SI inputs', () => {
  const current = validateCatalogCompatibility({ schemaVersion: 1, catalogVersion: 1, units: 'SI' });
  assert.equal(current.ok, true);
  assert.equal(current.reason, null);
  assert.equal(validateCatalogCompatibility({ schemaVersion: 2, catalogVersion: 1, units: 'SI' }).reason, 'SCHEMA_VERSION_UNSUPPORTED');
  assert.equal(validateCatalogCompatibility({ schemaVersion: 0, catalogVersion: 1, units: 'SI' }).reason, 'SCHEMA_VERSION_UNSUPPORTED');
  assert.equal(validateCatalogCompatibility({ schemaVersion: 1, catalogVersion: 2, units: 'SI' }).reason, 'CATALOG_VERSION_UNSUPPORTED');
  assert.equal(validateCatalogCompatibility({ schemaVersion: 1, catalogVersion: 1, units: 'imperial' }).reason, 'UNITS_UNSUPPORTED');
  assert.equal(validateCatalogCompatibility({ schemaVersion: 1, catalogVersion: 1 }).reason, 'UNITS_UNSUPPORTED');
  assert.equal(validateCatalogCompatibility({}).reason, 'SCHEMA_VERSION_UNSUPPORTED');
  assert.equal(validateCatalogCompatibility(null).reason, 'SCHEMA_VERSION_UNSUPPORTED');
});

test('support status derives from the capability registry and never claims learned', () => {
  assert.deepEqual(Object.keys(PARAMETER_CAPABILITY_REGISTRY), [...V1_PARAMETER_KEYS]);
  for (const definition of PARAMETER_DEFINITIONS) {
    assert.equal(isParameterImplemented(definition.key), true);
    assert.equal(isParameterEstimable(definition.key), false);
    assert.deepEqual(getParameterSupport(definition.key), {
      key: definition.key,
      status: 'SUPPORTED',
      implemented: true,
      estimable: false,
    });
  }
  assert.equal(getParameterSupport('unknown_key'), null);

  const capabilities = { speed_delta_urban: { implemented: true, estimable: true } };
  assert.equal(isParameterImplemented('speed_delta_urban', capabilities), true);
  assert.equal(isParameterEstimable('speed_delta_urban', capabilities), true);
  assert.equal(getParameterSupport('speed_delta_urban', capabilities).status, 'SUPPORTED');
  assert.equal(getParameterSupport('speed_delta_urban', capabilities).implemented, true);
  assert.equal(isParameterImplemented('speed_delta_urban'), true);
  // Reserved keys stay reserved even if a stray capability entry exists.
  assert.equal(getParameterSupport('lane_center_offset', { lane_center_offset: { implemented: true, estimable: true } }).status, 'RESERVED');
  assert.equal(isParameterImplemented('lane_center_offset', { lane_center_offset: { implemented: true } }), false);
  // Status FIXED is allowed; unknown/learned labels are not copied.
  const fixed = getParameterSupport('speed_delta_urban', { speed_delta_urban: { implemented: true, estimable: false, status: 'FIXED' } });
  assert.equal(fixed.status, 'FIXED');
  const bogus = getParameterSupport('speed_delta_urban', { speed_delta_urban: { implemented: false, estimable: false, status: 'LEARNED' } });
  assert.equal(bogus.status, 'UNSUPPORTED');
});

function cloneCatalog(source = PARAMETER_CATALOG) {
  return JSON.parse(canonicalJSON(source));
}

test('catalog self-validation reports closed errors for tampered catalogs', () => {
  const valid = validateCatalog(PARAMETER_CATALOG);
  assert.equal(valid.ok, true);

  const wrongSchema = cloneCatalog();
  wrongSchema.schemaVersion = 2;
  const wrongSchemaResult = validateCatalog(wrongSchema);
  assert.equal(wrongSchemaResult.ok, false);
  assert.ok(wrongSchemaResult.codes.includes(PARAMETER_CATALOG_ERRORS.SCHEMA_VERSION_UNSUPPORTED));

  const wrongUnits = cloneCatalog();
  wrongUnits.units = 'imperial';
  assert.ok(validateCatalog(wrongUnits).codes.includes(PARAMETER_CATALOG_ERRORS.UNITS_UNSUPPORTED));

  const badRange = cloneCatalog();
  badRange.definitions[0].min = 5;
  badRange.definitions[0].max = -5;
  assert.ok(validateCatalog(badRange).codes.includes(PARAMETER_CATALOG_ERRORS.DEFINITION_RANGE_INVALID));

  const badDefault = cloneCatalog();
  badDefault.definitions[0].default = 999;
  assert.ok(validateCatalog(badDefault).codes.includes(PARAMETER_CATALOG_ERRORS.DEFINITION_DEFAULT_OUT_OF_RANGE));

  const badUnit = cloneCatalog();
  badUnit.definitions[0].unit = 'furlongs';
  assert.ok(validateCatalog(badUnit).codes.includes(PARAMETER_CATALOG_ERRORS.DEFINITION_UNIT_INVALID));

  const badEvidence = cloneCatalog();
  badEvidence.definitions[0].evidence = null;
  assert.ok(validateCatalog(badEvidence).codes.includes(PARAMETER_CATALOG_ERRORS.DEFINITION_EVIDENCE_INVALID));

  const badTick = cloneCatalog();
  badTick.definitions[0].evidence.minExposureTicks = 600;
  assert.ok(validateCatalog(badTick).codes.includes(PARAMETER_CATALOG_ERRORS.DEFINITION_EVIDENCE_INVALID));

  const badSupport = cloneCatalog();
  badSupport.definitions[0].implemented = false;
  assert.ok(validateCatalog(badSupport).codes.includes(PARAMETER_CATALOG_ERRORS.DEFINITION_SUPPORT_MISMATCH));

  const missingDefinition = cloneCatalog();
  missingDefinition.definitions.pop();
  assert.ok(validateCatalog(missingDefinition).codes.includes(PARAMETER_CATALOG_ERRORS.DEFINITION_SET_INVALID));

  const reservedWithValue = cloneCatalog();
  reservedWithValue.reserved[0].default = 1;
  assert.ok(validateCatalog(reservedWithValue).codes.includes(PARAMETER_CATALOG_ERRORS.RESERVED_KEY_HAS_VALUES));

  const reservedStage = cloneCatalog();
  reservedStage.reserved[0].stage = 'M';
  assert.ok(validateCatalog(reservedStage).codes.includes(PARAMETER_CATALOG_ERRORS.RESERVED_KEY_STAGE_INVALID));

  const badCap = cloneCatalog();
  badCap.safetyCaps[0].keys.push('unknown_ceiling_key');
  assert.ok(validateCatalog(badCap).codes.includes(PARAMETER_CATALOG_ERRORS.SAFETY_CAP_INVALID));

  const badCategory = cloneCatalog();
  badCategory.categories[0].slots[0].stage = 'X';
  assert.ok(validateCatalog(badCategory).codes.includes(PARAMETER_CATALOG_ERRORS.SCHEMA_CATEGORY_INVALID));

  const invalidInput = validateCatalog(null);
  assert.equal(invalidInput.ok, false);
  assert.deepEqual(invalidInput.codes, ['CATALOG_INVALID']);

  // Custom capabilities are accepted only when the definitions match them.
  const withCapabilities = cloneCatalog();
  withCapabilities.definitions[0].implemented = true;
  withCapabilities.definitions[0].estimable = true;
  withCapabilities.definitions[0].status = 'SUPPORTED';
  const caps = Object.fromEntries(V1_PARAMETER_KEYS.map((key) => [
    key,
    key === 'speed_delta_urban'
      ? { implemented: true, estimable: true }
      : { implemented: true, estimable: false },
  ]));
  assert.equal(validateCatalog(withCapabilities, { capabilities: caps }).ok, true);
  assert.equal(validateCatalog(withCapabilities).ok, false);
});

test('catalog serialization and lookups are deterministic', () => {
  const snapshot = assertDeterministic(() => ({
    schema: PARAMETER_SCHEMA,
    defaults: PARAMETER_DEFAULTS,
    keys: PARAMETER_SCHEMA_KEYS,
    definitions: PARAMETER_DEFINITIONS,
    reserved: RESERVED_PARAMETER_ENTRIES,
    safetyCaps: SAFETY_CAP_RULES.map((rule) => ({
      id: rule.id,
      keys: rule.keys,
      kind: rule.kind,
      status: rule.status,
      summary: rule.summary,
    })),
    validation: validateParameterValue('curve_lateral_accel', 2.5, { unit: 'm/s²' }),
    rejection: validateParameterValue('curve_lateral_accel', 100),
  }));
  assert.equal(JSON.parse(canonicalJSON(snapshot)).keys.length, 80);
  assert.equal(snapshot.validation.ok, true);
  assert.equal(snapshot.rejection.reason, 'VALUE_OUT_OF_RANGE');
  assert.equal(canonicalJSON(PARAMETER_CATALOG), canonicalJSON(PARAMETER_CATALOG));
  assert.equal(getParameter('desired_acceleration'), getParameter('desired_acceleration'));
});
