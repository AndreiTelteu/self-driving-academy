/**
 * Versioned driving-style parameter registry: the V1 catalog of 24 initial
 * learning target (M) keys with canonical SI units, inclusive ranges, defaults,
 * roles, evidence semantics and safety-cap metadata, plus 56 reserved extension
 * (R) schema slots for the 80-key catalog.
 *
 * Invariants: pure domain data and helpers; no DOM, renderer, wall clock or
 * randomness. Base vehicle physics constants remain in `driver.js` and are
 * referenced read-only through `BASE_PHYSICS_BOUNDARY`, never mixed into the
 * style catalog. `implemented`/`estimable` derive from a capability registry,
 * never from editable catalog data. Validation refuses unknown or reserved
 * keys, unit mismatches, non-finite values and out-of-range values with closed
 * reason codes.
 *
 * Exports: catalog/schema data, lookup and validation helpers, defaults,
 * closed reason/error codes and the read-only base physics boundary.
 */
import { BASE_VEHICLE_PHYSICS } from './driver.js';

export const PARAMETER_SCHEMA_VERSION = 1;
export const PARAMETER_CATALOG_VERSION = 1;
export const PARAMETER_UNITS = 'SI';
export const PARAMETER_TICK_HZ = 120;
export const PARAMETER_TOTAL_KEYS = 80;
export const V1_PARAMETER_KEY_COUNT = 24;
export const RESERVED_PARAMETER_KEY_COUNT = 56;

export const PARAMETER_STAGES = Object.freeze({
  INITIAL: 'M',
  RESERVED: 'R',
});

export const PARAMETER_SUPPORT_STATUS = Object.freeze({
  UNSUPPORTED: 'UNSUPPORTED',
  FIXED: 'FIXED',
  RESERVED: 'RESERVED',
  SUPPORTED: 'SUPPORTED',
});

/** Closed reasons for value/assignment validation and version compatibility. */
export const PARAMETER_REASONS = Object.freeze({
  KEY_UNKNOWN: 'KEY_UNKNOWN',
  KEY_EXTENSION_STAGE: 'KEY_EXTENSION_STAGE',
  UNIT_MISMATCH: 'UNIT_MISMATCH',
  VALUE_NOT_FINITE: 'VALUE_NOT_FINITE',
  VALUE_OUT_OF_RANGE: 'VALUE_OUT_OF_RANGE',
  ENTRY_INVALID: 'ENTRY_INVALID',
  ENTRIES_EMPTY: 'ENTRIES_EMPTY',
  DUPLICATE_KEY: 'DUPLICATE_KEY',
  SCHEMA_VERSION_UNSUPPORTED: 'SCHEMA_VERSION_UNSUPPORTED',
  CATALOG_VERSION_UNSUPPORTED: 'CATALOG_VERSION_UNSUPPORTED',
  UNITS_UNSUPPORTED: 'UNITS_UNSUPPORTED',
});

/** Closed error codes for catalog self-validation. */
export const PARAMETER_CATALOG_ERRORS = Object.freeze({
  CATALOG_INVALID: 'CATALOG_INVALID',
  SCHEMA_VERSION_UNSUPPORTED: 'SCHEMA_VERSION_UNSUPPORTED',
  CATALOG_VERSION_UNSUPPORTED: 'CATALOG_VERSION_UNSUPPORTED',
  UNITS_UNSUPPORTED: 'UNITS_UNSUPPORTED',
  SCHEMA_CATEGORY_INVALID: 'SCHEMA_CATEGORY_INVALID',
  SCHEMA_KEY_COUNT_INVALID: 'SCHEMA_KEY_COUNT_INVALID',
  SCHEMA_DUPLICATE_KEY: 'SCHEMA_DUPLICATE_KEY',
  DEFINITION_SET_INVALID: 'DEFINITION_SET_INVALID',
  DEFINITION_KEY_UNKNOWN: 'DEFINITION_KEY_UNKNOWN',
  DEFINITION_KEY_DUPLICATE: 'DEFINITION_KEY_DUPLICATE',
  DEFINITION_CATEGORY_MISMATCH: 'DEFINITION_CATEGORY_MISMATCH',
  DEFINITION_STAGE_INVALID: 'DEFINITION_STAGE_INVALID',
  DEFINITION_UNIT_INVALID: 'DEFINITION_UNIT_INVALID',
  DEFINITION_RANGE_INVALID: 'DEFINITION_RANGE_INVALID',
  DEFINITION_DEFAULT_OUT_OF_RANGE: 'DEFINITION_DEFAULT_OUT_OF_RANGE',
  DEFINITION_ROLE_INVALID: 'DEFINITION_ROLE_INVALID',
  DEFINITION_EVIDENCE_INVALID: 'DEFINITION_EVIDENCE_INVALID',
  DEFINITION_SUPPORT_MISMATCH: 'DEFINITION_SUPPORT_MISMATCH',
  RESERVED_SET_INVALID: 'RESERVED_SET_INVALID',
  RESERVED_KEY_UNKNOWN: 'RESERVED_KEY_UNKNOWN',
  RESERVED_KEY_DUPLICATE: 'RESERVED_KEY_DUPLICATE',
  RESERVED_KEY_STAGE_INVALID: 'RESERVED_KEY_STAGE_INVALID',
  RESERVED_KEY_CATEGORY_MISMATCH: 'RESERVED_KEY_CATEGORY_MISMATCH',
  RESERVED_KEY_HAS_VALUES: 'RESERVED_KEY_HAS_VALUES',
  SAFETY_CAP_INVALID: 'SAFETY_CAP_INVALID',
});

/** Canonical SI/unit labels used by the 80-key schema (exact doc strings). */
export const CANONICAL_UNITS = Object.freeze({
  MPS: 'm/s',
  MPS2: 'm/s²',
  MPS3: 'm/s³',
  SECONDS: 's',
  METRES: 'm',
  RATIO: 'ratio',
  PER_SECOND: '1/s',
  PROBABILITY: 'probability',
  WEIGHT: 'weight',
  SECONDS_PER_TURN: 's/turn',
  SECONDS_PER_SIGNAL: 's/signal',
  RAD_PER_SECOND: 'rad/s',
});
const CANONICAL_UNIT_SET = new Set(Object.values(CANONICAL_UNITS));

/** Closed evidence contexts used by the per-key evidence semantics. */
export const EVIDENCE_CONTEXTS = Object.freeze({
  FREE_TRAFFIC_URBAN: 'FREE_TRAFFIC_URBAN',
  FREE_TRAFFIC_RESIDENTIAL: 'FREE_TRAFFIC_RESIDENTIAL',
  FREE_TRAFFIC_CURVE: 'FREE_TRAFFIC_CURVE',
  FREE_TRAFFIC_APPROACH: 'FREE_TRAFFIC_APPROACH',
  FREE_TRAFFIC: 'FREE_TRAFFIC',
  FREE_TRAFFIC_STIMULUS: 'FREE_TRAFFIC_OBSERVABLE_STIMULUS',
  LEADER_FOLLOWING: 'LEADER_FOLLOWING',
  LEADER_QUEUE: 'LEADER_QUEUE',
  RED_ELIGIBLE: 'RED_ELIGIBLE',
  GREEN_UNBLOCKED_DEPARTURE: 'GREEN_UNBLOCKED_DEPARTURE',
  STOP_ELIGIBLE: 'STOP_ELIGIBLE',
  YIELD_OBSERVED_PRIORITY: 'YIELD_OBSERVED_PRIORITY',
  LANE_CHANGE_OPTIONAL: 'LANE_CHANGE_OPTIONAL',
});
const EVIDENCE_CONTEXT_SET = new Set(Object.values(EVIDENCE_CONTEXTS));

/** Closed evidence channel identifiers. */
export const EVIDENCE_CHANNELS = Object.freeze({
  SPEED_SAMPLE: 'speed_sample',
  ACCELERATION: 'acceleration',
  DECELERATION: 'deceleration',
  HEADWAY_PAIR: 'headway_pair',
  STOP_OPPORTUNITY_RESULT: 'stop_opportunity_result',
  DEPARTURE_DELAY: 'departure_delay',
  STOP_RESULT: 'stop_result',
  LANE_CHANGE_RESULT: 'lane_change_result',
  MEASURED_TICK_GAP: 'measured_tick_gap',
});
const EVIDENCE_CHANNEL_SET = new Set(Object.values(EVIDENCE_CHANNELS));

/** Closed evidence requirement tokens recorded per key. */
export const EVIDENCE_REQUIREMENTS = Object.freeze({
  USABLE_FREE_TRAFFIC_PREFIX: 'USABLE_FREE_TRAFFIC_PREFIX',
  INTENTIONAL_NORMALIZED_FEATURE: 'INTENTIONAL_NORMALIZED_FEATURE',
  KNOWN_CURVE_RADIUS: 'KNOWN_CURVE_RADIUS',
  EXCLUDES_CAPABILITY_LIMITED: 'EXCLUDES_CAPABILITY_LIMITED',
  STOP_NOT_REQUIRED: 'STOP_NOT_REQUIRED',
  USABLE_ELIGIBLE_PREFIX: 'USABLE_ELIGIBLE_PREFIX',
  EXCLUDES_ARTIFACT_WINDOWS: 'EXCLUDES_ARTIFACT_WINDOWS',
  TICK_TO_TICK_SI_SAMPLES: 'TICK_TO_TICK_SI_SAMPLES',
  EXCLUDES_MECHANICAL_SATURATION: 'EXCLUDES_MECHANICAL_SATURATION',
  OBSERVABLE_STIMULUS: 'OBSERVABLE_STIMULUS',
  MEASURED_REACTION_TICKS: 'MEASURED_REACTION_TICKS',
  VARIED_SPEEDS: 'VARIED_SPEEDS',
  EGO_AND_LEADER_BELOW_0_1_MPS: 'EGO_AND_LEADER_BELOW_0_1_MPS',
  SEPARATELY_OBSERVED_SPEED_GAIN: 'SEPARATELY_OBSERVED_SPEED_GAIN',
  CERTAIN_RED_DENOMINATOR: 'CERTAIN_RED_DENOMINATOR',
  GREEN_UNBLOCKED: 'GREEN_UNBLOCKED',
  DEPARTURE_TICKS_AT_120_HZ: 'DEPARTURE_TICKS_AT_120_HZ',
  SIGNED_POSITIVE_BEFORE_LINE: 'SIGNED_POSITIVE_BEFORE_LINE',
  SECONDS_HORIZON: 'SECONDS_HORIZON',
  FREE_TRAFFIC_PREFIX: 'FREE_TRAFFIC_PREFIX',
  STOP_LINE_CONTEXT: 'STOP_LINE_CONTEXT',
  ROLLING_STOP_SEPARATE: 'ROLLING_STOP_SEPARATE',
  MEASURED_DWELL_TICKS: 'MEASURED_DWELL_TICKS',
  MEASURED_OFFSET_M: 'MEASURED_OFFSET_M',
  ACCEPTED_REFUSED_SEPARATION: 'ACCEPTED_REFUSED_SEPARATION',
  OPTIONAL_LANE_CHANGE: 'OPTIONAL_LANE_CHANGE',
  EXCLUDES_ROUTE_REQUIRED: 'EXCLUDES_ROUTE_REQUIRED',
  MEASURED_TICK_GAPS: 'MEASURED_TICK_GAPS',
});
const EVIDENCE_REQUIREMENT_SET = new Set(Object.values(EVIDENCE_REQUIREMENTS));

/** Closed kinds for planned policy safety ceilings. */
export const SAFETY_CAP_KINDS = Object.freeze({
  CORRIDOR_CLAMP: 'CORRIDOR_CLAMP',
  RATE_LIMIT: 'RATE_LIMIT',
  ADHESION_CAP: 'ADHESION_CAP',
  MINIMUM_FLOOR: 'MINIMUM_FLOOR',
  EFFECTIVE_FLOOR: 'EFFECTIVE_FLOOR',
  EFFECTIVE_MAX: 'EFFECTIVE_MAX',
  POLICY_MAX: 'POLICY_MAX',
  MINIMUM_DURATION: 'MINIMUM_DURATION',
  DEPENDENT_CAP: 'DEPENDENT_CAP',
  SERVICE_STOP: 'SERVICE_STOP',
  EFFECTIVE_GAP: 'EFFECTIVE_GAP',
});
const SAFETY_CAP_KIND_SET = new Set(Object.values(SAFETY_CAP_KINDS));

export const SAFETY_CAP_STATUS = Object.freeze({
  PLANNED_POLICY: 'PLANNED_POLICY',
});

/* -------------------------------------------------------------------------- */
/* 80-key schema layout: 10 categories x 8 slots (24 M + 56 R)                */
/* -------------------------------------------------------------------------- */

function buildCategories(raw) {
  return Object.freeze(raw.map(([id, label, slots], order) => Object.freeze({
    id,
    label,
    order,
    slots: Object.freeze(slots.map(([key, stage]) => Object.freeze({ key, stage }))),
  })));
}

export const PARAMETER_CATEGORIES = buildCategories([
  ['speed_pacing', 'Speed and pacing', [
    ['speed_delta_urban', 'M'],
    ['speed_delta_residential', 'M'],
    ['speed_delta_arterial', 'R'],
    ['curve_lateral_accel', 'M'],
    ['intersection_approach_speed', 'M'],
    ['cruise_speed_variability', 'R'],
    ['overtake_speed_bonus', 'R'],
    ['cruise_accel_deadband', 'R'],
  ]],
  ['acceleration_braking', 'Acceleration and braking', [
    ['desired_acceleration', 'M'],
    ['comfort_deceleration', 'M'],
    ['acceleration_jerk', 'M'],
    ['braking_jerk', 'R'],
    ['throttle_release_delay', 'R'],
    ['brake_reaction_delay', 'M'],
    ['launch_intensity', 'R'],
    ['coasting_bias', 'R'],
  ]],
  ['following_distances', 'Following and distances', [
    ['following_time_headway', 'M'],
    ['following_min_gap', 'M'],
    ['queue_standstill_gap', 'M'],
    ['cutin_brake_response', 'R'],
    ['following_speed_gain', 'M'],
    ['closing_ttc_threshold', 'R'],
    ['leader_change_delay', 'R'],
    ['following_hysteresis', 'R'],
  ]],
  ['traffic_signals', 'Traffic signals', [
    ['red_stop_probability', 'M'],
    ['yellow_stop_probability', 'R'],
    ['green_start_delay', 'M'],
    ['red_stop_line_offset', 'M'],
    ['red_run_gap_acceptance', 'R'],
    ['yellow_commit_time', 'R'],
    ['green_launch_acceleration', 'R'],
    ['late_red_brake_threshold', 'M'],
  ]],
  ['stop_priority', 'STOP and priority', [
    ['stop_full_probability', 'M'],
    ['stop_dwell_time', 'M'],
    ['stop_line_offset', 'M'],
    ['yield_time_gap', 'M'],
    ['rolling_stop_speed', 'R'],
    ['priority_assertiveness', 'R'],
    ['allway_stop_patience', 'R'],
    ['blocked_intersection_entry_probability', 'R'],
  ]],
  ['lane_change_overtaking', 'Lane change and overtaking', [
    ['lane_change_front_gap', 'M'],
    ['lane_change_back_gap', 'M'],
    ['lane_change_speed_gain', 'M'],
    ['lane_change_cooldown', 'M'],
    ['lane_change_duration', 'R'],
    ['signal_lead_time', 'R'],
    ['signal_use_probability', 'R'],
    ['pass_on_right_probability', 'R'],
  ]],
  ['lateral_control_turns', 'Lateral control and turns', [
    ['lane_center_offset', 'R'],
    ['steering_response_time', 'R'],
    ['steering_rate_limit', 'R'],
    ['turn_entry_speed', 'R'],
    ['turn_exit_acceleration', 'R'],
    ['corner_cutting_bias', 'R'],
    ['lateral_clearance', 'R'],
    ['lateral_correction_deadband', 'R'],
  ]],
  ['routes_recovery', 'Routes and recovery', [
    ['route_time_weight', 'R'],
    ['route_distance_weight', 'R'],
    ['route_turn_penalty', 'R'],
    ['route_signal_penalty', 'R'],
    ['route_congestion_penalty', 'R'],
    ['reroute_patience', 'R'],
    ['u_turn_willingness', 'R'],
    ['reverse_recovery_duration', 'R'],
  ]],
  ['pedestrians_hazards', 'Pedestrians and hazards', [
    ['pedestrian_yield_probability', 'R'],
    ['pedestrian_clearance', 'R'],
    ['hazard_reaction_delay', 'R'],
    ['obstacle_clearance', 'R'],
    ['emergency_brake_intensity', 'R'],
    ['evasive_steer_willingness', 'R'],
    ['crosswalk_approach_speed', 'R'],
    ['horn_use_probability', 'R'],
  ]],
  ['pickup_passenger_comfort', 'Pickup and passenger comfort', [
    ['pickup_approach_speed', 'R'],
    ['pickup_curb_distance', 'R'],
    ['pickup_stop_precision', 'R'],
    ['pickup_dwell_time', 'R'],
    ['dropoff_approach_speed', 'R'],
    ['dropoff_curb_distance', 'R'],
    ['occupied_acceleration_scale', 'R'],
    ['occupied_lateral_accel_scale', 'R'],
  ]],
]);

export const PARAMETER_SCHEMA_KEYS = Object.freeze(
  PARAMETER_CATEGORIES.flatMap((category) => category.slots.map((slot) => slot.key)),
);

const SLOT_BY_KEY = new Map();
for (const category of PARAMETER_CATEGORIES) {
  for (const slot of category.slots) {
    SLOT_BY_KEY.set(slot.key, Object.freeze({ category: category.id, stage: slot.stage }));
  }
}

/* -------------------------------------------------------------------------- */
/* Planned safety ceilings (metadata only; policy layer not implemented)      */
/* -------------------------------------------------------------------------- */

function capRule(id, keys, kind, fields, summary) {
  return Object.freeze({
    id,
    keys: Object.freeze([...keys]),
    kind,
    status: SAFETY_CAP_STATUS.PLANNED_POLICY,
    failClosed: true,
    ...fields,
    summary,
  });
}

export const SAFETY_CAP_RULES = Object.freeze([
  capRule('LANE_CORRIDOR_CLAMP', ['lane_center_offset', 'corner_cutting_bias'], SAFETY_CAP_KINDS.CORRIDOR_CLAMP, {
    corridorFormula: 'lane_width / 2 - track / 2 - 0.2',
    unit: CANONICAL_UNITS.METRES,
    failClosed: true,
  }, 'Clamped to the lane corridor lane_width / 2 - track / 2 - 0.2 m'),
  capRule('STEERING_RATE_LIMIT', ['steering_rate_limit'], SAFETY_CAP_KINDS.RATE_LIMIT, {
    maxRadPerSecond: 1.5,
    documentedPerTickRad: 0.025,
    tickHz: PARAMETER_TICK_HZ,
    unit: CANONICAL_UNITS.RAD_PER_SECOND,
  }, 'Capped at 1.5 rad/s (0.025 rad per tick at 120 Hz)'),
  capRule('TURN_ENTRY_SPEED_ADHESION', ['turn_entry_speed'], SAFETY_CAP_KINDS.ADHESION_CAP, {
    capFormula: 'min(sqrt(curve_lateral_accel * radius), controller_projection)',
    dependsOn: Object.freeze(['curve_lateral_accel']),
    unit: CANONICAL_UNITS.MPS,
  }, 'Capped by adhesion min(sqrt(curve_lateral_accel × radius), controller projection)'),
  capRule('LATERAL_CLEARANCE_FLOOR', ['lateral_clearance'], SAFETY_CAP_KINDS.MINIMUM_FLOOR, {
    floorFormula: 'track + 0.2',
    unit: CANONICAL_UNITS.METRES,
    belowFloor: 'REFUSE_MANEUVER',
  }, 'Minimum floor track + 0.2 m; declared space below the floor refuses the maneuver'),
  capRule('PRIORITY_ASSERTIVENESS_YIELD_FLOOR', ['priority_assertiveness'], SAFETY_CAP_KINDS.EFFECTIVE_FLOOR, {
    effectiveYieldGapFloorSeconds: 3,
    inertWhen: 'yield_time_gap < 3',
    unit: CANONICAL_UNITS.SECONDS,
  }, 'Effective yield gap floor 3 s; a lower yield_time_gap makes the key inert'),
  capRule('BLOCKED_INTERSECTION_ENTRY_CAP', ['blocked_intersection_entry_probability'], SAFETY_CAP_KINDS.EFFECTIVE_MAX, {
    effectiveMax: 0.5,
    absoluteVeto: 'OCCUPIED_EXIT',
  }, 'Effective entry probability capped at 0.5; occupied exit has absolute veto'),
  capRule('ROLLING_STOP_SPEED_POLICY_MAX', ['rolling_stop_speed'], SAFETY_CAP_KINDS.POLICY_MAX, {
    policyMax: 2.5,
    catalogRangeExtendsTo: 5,
    unit: CANONICAL_UNITS.MPS,
  }, 'Policy maximum 2.5 m/s even though the catalog range extends to 5 m/s'),
  capRule('LANE_CHANGE_DURATION_MIN', ['lane_change_duration'], SAFETY_CAP_KINDS.MINIMUM_DURATION, {
    minSeconds: 1,
    minTicks: 120,
    tickHz: PARAMETER_TICK_HZ,
    unit: CANONICAL_UNITS.SECONDS,
  }, 'Minimum effective maneuver duration 1 s (120 ticks at 120 Hz)'),
  capRule('REVERSE_RECOVERY_DURATION_MIN', ['reverse_recovery_duration'], SAFETY_CAP_KINDS.MINIMUM_DURATION, {
    minSeconds: 2.5,
    minTicks: 300,
    tickHz: PARAMETER_TICK_HZ,
    unit: CANONICAL_UNITS.SECONDS,
  }, 'Minimum effective duration 2.5 s (300 ticks at 120 Hz)'),
  capRule('PICKUP_STOP_PRECISION_FLOOR', ['pickup_stop_precision'], SAFETY_CAP_KINDS.MINIMUM_FLOOR, {
    minFloor: 0.05,
    unit: CANONICAL_UNITS.METRES,
    stopWindow: 'INSIDE_BAY',
  }, 'Minimum precision floor 0.05 m; stop window must remain inside the bay'),
  capRule('PEDESTRIAN_CLEARANCE_FLOOR', ['pedestrian_clearance'], SAFETY_CAP_KINDS.MINIMUM_FLOOR, {
    floorFormula: 'track + 0.5',
    unit: CANONICAL_UNITS.METRES,
    insideMarginSpeed: 0,
  }, 'Minimum floor track + 0.5 m; an obstacle/pedestrian already inside the margin commands 0 m/s'),
  capRule('OCCUPIED_SCALES_DEPENDENT_CAP', ['occupied_acceleration_scale', 'occupied_lateral_accel_scale'], SAFETY_CAP_KINDS.DEPENDENT_CAP, {
    dependsOn: Object.freeze(['comfort_deceleration', 'curve_lateral_accel', 'class_adhesion_grip_g']),
  }, 'Capped by comfort_deceleration, curve_lateral_accel, and available class adhesion grip × g'),
  capRule('SERVICE_STOP_APPROACH_AND_DEPARTURE', ['pickup_approach_speed', 'pickup_dwell_time', 'dropoff_approach_speed'], SAFETY_CAP_KINDS.SERVICE_STOP, {
    approachSpeedCap: 'STOPPING_DISTANCE_TO_MARKED_POINT',
    departureSpeedBelowMps: 0.3,
    requires: Object.freeze(['VALID_STOP', 'CONFIRMED_RIDE_STATE', 'DWELL']),
  }, 'Approach speed capped by stopping distance to the marked point; departure requires a valid stop, confirmed ride state, dwell and speed below 0.3 m/s'),
  capRule('RED_RUN_GAP_ACCEPTANCE_FLOOR', ['red_run_gap_acceptance'], SAFETY_CAP_KINDS.EFFECTIVE_GAP, {
    effectiveGapFormula: 'max(key, 3 s)',
    minEffectiveSeconds: 3,
    unknownGap: 'REFUSE_CROSSING',
    unit: CANONICAL_UNITS.SECONDS,
  }, 'Effective gap requirement max(key, 3 s); an unknown gap refuses the crossing'),
]);

const NO_SAFETY_CAPS = Object.freeze([]);
const SAFETY_CAPS_BY_KEY = new Map();
for (const rule of SAFETY_CAP_RULES) {
  for (const key of rule.keys) {
    if (!SAFETY_CAPS_BY_KEY.has(key)) SAFETY_CAPS_BY_KEY.set(key, []);
    SAFETY_CAPS_BY_KEY.get(key).push(rule);
  }
}
for (const [key, rules] of SAFETY_CAPS_BY_KEY) {
  SAFETY_CAPS_BY_KEY.set(key, Object.freeze(rules));
}

/* -------------------------------------------------------------------------- */
/* Capability registry: implemented/estimable are derived, never editable in  */
/* catalog data. The 24 V1 M keys each have a real pure policy consumer in    */
/* src/sim/autonomy/ (PBI 303 cruise/following/longitudinal, PBI 304 lateral/ */
/* lane-change, PBI 305 signals/STOP, PBI 306 yield), so `implemented` is     */
/* true for them and the explanation influence gate only accepts these keys.  */
/* `estimable` stays false until the live evidence/learning pipeline is wired */
/* (PBI 295 provides pure estimators only). Reserved R keys are never listed. */
/* -------------------------------------------------------------------------- */

const IMPLEMENTED_V1_POLICY_KEYS = Object.freeze([
  'speed_delta_urban',
  'speed_delta_residential',
  'curve_lateral_accel',
  'intersection_approach_speed',
  'desired_acceleration',
  'comfort_deceleration',
  'acceleration_jerk',
  'brake_reaction_delay',
  'following_time_headway',
  'following_min_gap',
  'queue_standstill_gap',
  'following_speed_gain',
  'red_stop_probability',
  'green_start_delay',
  'red_stop_line_offset',
  'late_red_brake_threshold',
  'stop_full_probability',
  'stop_dwell_time',
  'stop_line_offset',
  'yield_time_gap',
  'lane_change_front_gap',
  'lane_change_back_gap',
  'lane_change_speed_gain',
  'lane_change_cooldown',
]);

export const PARAMETER_CAPABILITY_REGISTRY = Object.freeze(
  Object.fromEntries(IMPLEMENTED_V1_POLICY_KEYS.map((key) => [
    key,
    Object.freeze({
      implemented: true,
      estimable: false,
    }),
  ])),
);

function capabilityFor(key, capabilities) {
  if (!capabilities || typeof capabilities !== 'object') return null;
  const entry = capabilities[key];
  if (!entry || typeof entry !== 'object') return null;
  return entry;
}

function deriveSupport(key, stage, capabilities = PARAMETER_CAPABILITY_REGISTRY) {
  if (stage !== PARAMETER_STAGES.INITIAL) {
    return Object.freeze({
      key,
      status: PARAMETER_SUPPORT_STATUS.RESERVED,
      implemented: false,
      estimable: false,
    });
  }
  const capability = capabilityFor(key, capabilities);
  const implemented = capability !== null && capability.implemented === true;
  const estimable = capability !== null && capability.estimable === true;
  let status = implemented ? PARAMETER_SUPPORT_STATUS.SUPPORTED : PARAMETER_SUPPORT_STATUS.UNSUPPORTED;
  if (capability !== null && capability.status === PARAMETER_SUPPORT_STATUS.FIXED) {
    status = PARAMETER_SUPPORT_STATUS.FIXED;
  }
  return Object.freeze({ key, status, implemented, estimable });
}

/* -------------------------------------------------------------------------- */
/* V1 catalog definitions (24 M keys) with evidence semantics and safety caps */
/* -------------------------------------------------------------------------- */

function buildEvidence({ context, channel, minEpisodes, minDurationSeconds = null, requirements = [] }) {
  return Object.freeze({
    context,
    channel,
    minEpisodes,
    minDurationSeconds,
    minExposureTicks: minDurationSeconds === null
      ? null
      : Math.ceil(minDurationSeconds * PARAMETER_TICK_HZ),
    requirements: Object.freeze([...requirements]),
  });
}

function buildDefinition(raw) {
  const slot = SLOT_BY_KEY.get(raw.key);
  const support = deriveSupport(raw.key, slot.stage, PARAMETER_CAPABILITY_REGISTRY);
  return Object.freeze({
    key: raw.key,
    category: slot.category,
    unit: raw.unit,
    min: raw.min,
    max: raw.max,
    default: raw.default,
    role: raw.role,
    stage: slot.stage,
    initialLearningTarget: slot.stage === PARAMETER_STAGES.INITIAL,
    reserved: false,
    status: support.status,
    implemented: support.implemented,
    estimable: support.estimable,
    evidence: raw.evidence,
    safetyCaps: SAFETY_CAPS_BY_KEY.get(raw.key) || NO_SAFETY_CAPS,
  });
}

export const PARAMETER_DEFINITIONS = Object.freeze([
  buildDefinition({
    key: 'speed_delta_urban',
    unit: CANONICAL_UNITS.MPS,
    min: -8,
    max: 15,
    default: 0,
    role: 'Desired difference from the urban speed limit',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.FREE_TRAFFIC_URBAN,
      channel: EVIDENCE_CHANNELS.SPEED_SAMPLE,
      minEpisodes: 1,
      minDurationSeconds: 10,
      requirements: [EVIDENCE_REQUIREMENTS.USABLE_FREE_TRAFFIC_PREFIX],
    }),
  }),
  buildDefinition({
    key: 'speed_delta_residential',
    unit: CANONICAL_UNITS.MPS,
    min: -8,
    max: 12,
    default: 0,
    role: 'Desired difference on residential streets',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.FREE_TRAFFIC_RESIDENTIAL,
      channel: EVIDENCE_CHANNELS.SPEED_SAMPLE,
      minEpisodes: 1,
      minDurationSeconds: 10,
      requirements: [EVIDENCE_REQUIREMENTS.USABLE_FREE_TRAFFIC_PREFIX],
    }),
  }),
  buildDefinition({
    key: 'curve_lateral_accel',
    unit: CANONICAL_UNITS.MPS2,
    min: 0.5,
    max: 8,
    default: 2.5,
    role: 'Preferred lateral acceleration in curves',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.FREE_TRAFFIC_CURVE,
      channel: EVIDENCE_CHANNELS.ACCELERATION,
      minEpisodes: 3,
      requirements: [
        EVIDENCE_REQUIREMENTS.INTENTIONAL_NORMALIZED_FEATURE,
        EVIDENCE_REQUIREMENTS.KNOWN_CURVE_RADIUS,
        EVIDENCE_REQUIREMENTS.EXCLUDES_CAPABILITY_LIMITED,
      ],
    }),
  }),
  buildDefinition({
    key: 'intersection_approach_speed',
    unit: CANONICAL_UNITS.MPS,
    min: 1,
    max: 20,
    default: 6,
    role: 'Approach speed when no stop is imposed',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.FREE_TRAFFIC_APPROACH,
      channel: EVIDENCE_CHANNELS.SPEED_SAMPLE,
      minEpisodes: 3,
      requirements: [
        EVIDENCE_REQUIREMENTS.STOP_NOT_REQUIRED,
        EVIDENCE_REQUIREMENTS.USABLE_ELIGIBLE_PREFIX,
      ],
    }),
  }),
  buildDefinition({
    key: 'desired_acceleration',
    unit: CANONICAL_UNITS.MPS2,
    min: 0.2,
    max: 6,
    default: 1.5,
    role: 'Preferred acceleration while moving',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.FREE_TRAFFIC,
      channel: EVIDENCE_CHANNELS.ACCELERATION,
      minEpisodes: 3,
      requirements: [
        EVIDENCE_REQUIREMENTS.INTENTIONAL_NORMALIZED_FEATURE,
        EVIDENCE_REQUIREMENTS.EXCLUDES_ARTIFACT_WINDOWS,
      ],
    }),
  }),
  buildDefinition({
    key: 'comfort_deceleration',
    unit: CANONICAL_UNITS.MPS2,
    min: 0.3,
    max: 8,
    default: 2,
    role: 'Usual deceleration magnitude',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.FREE_TRAFFIC,
      channel: EVIDENCE_CHANNELS.DECELERATION,
      minEpisodes: 3,
      requirements: [
        EVIDENCE_REQUIREMENTS.INTENTIONAL_NORMALIZED_FEATURE,
        EVIDENCE_REQUIREMENTS.EXCLUDES_ARTIFACT_WINDOWS,
      ],
    }),
  }),
  buildDefinition({
    key: 'acceleration_jerk',
    unit: CANONICAL_UNITS.MPS3,
    min: 0.2,
    max: 15,
    default: 2,
    role: 'Rate of acceleration increase',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.FREE_TRAFFIC,
      channel: EVIDENCE_CHANNELS.ACCELERATION,
      minEpisodes: 3,
      requirements: [
        EVIDENCE_REQUIREMENTS.TICK_TO_TICK_SI_SAMPLES,
        EVIDENCE_REQUIREMENTS.EXCLUDES_MECHANICAL_SATURATION,
      ],
    }),
  }),
  buildDefinition({
    key: 'brake_reaction_delay',
    unit: CANONICAL_UNITS.SECONDS,
    min: 0,
    max: 3,
    default: 0.5,
    role: 'Reaction delay to an observable stimulus',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.FREE_TRAFFIC_STIMULUS,
      channel: EVIDENCE_CHANNELS.DECELERATION,
      minEpisodes: 3,
      requirements: [
        EVIDENCE_REQUIREMENTS.OBSERVABLE_STIMULUS,
        EVIDENCE_REQUIREMENTS.MEASURED_REACTION_TICKS,
      ],
    }),
  }),
  buildDefinition({
    key: 'following_time_headway',
    unit: CANONICAL_UNITS.SECONDS,
    min: 0.2,
    max: 5,
    default: 1.8,
    role: 'Target time headway to the leader',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.LEADER_FOLLOWING,
      channel: EVIDENCE_CHANNELS.HEADWAY_PAIR,
      minEpisodes: 3,
      requirements: [EVIDENCE_REQUIREMENTS.VARIED_SPEEDS],
    }),
  }),
  buildDefinition({
    key: 'following_min_gap',
    unit: CANONICAL_UNITS.METRES,
    min: 0.2,
    max: 15,
    default: 3,
    role: 'Fixed gap added to the time headway',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.LEADER_FOLLOWING,
      channel: EVIDENCE_CHANNELS.HEADWAY_PAIR,
      minEpisodes: 3,
      requirements: [EVIDENCE_REQUIREMENTS.VARIED_SPEEDS],
    }),
  }),
  buildDefinition({
    key: 'queue_standstill_gap',
    unit: CANONICAL_UNITS.METRES,
    min: 0.2,
    max: 10,
    default: 2,
    role: 'Desired gap in a stopped queue',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.LEADER_QUEUE,
      channel: EVIDENCE_CHANNELS.HEADWAY_PAIR,
      minEpisodes: 3,
      requirements: [EVIDENCE_REQUIREMENTS.EGO_AND_LEADER_BELOW_0_1_MPS],
    }),
  }),
  buildDefinition({
    key: 'following_speed_gain',
    unit: CANONICAL_UNITS.PER_SECOND,
    min: 0.1,
    max: 2,
    default: 0.7,
    role: 'Response to speed difference from the leader',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.LEADER_FOLLOWING,
      channel: EVIDENCE_CHANNELS.HEADWAY_PAIR,
      minEpisodes: 3,
      requirements: [
        EVIDENCE_REQUIREMENTS.VARIED_SPEEDS,
        EVIDENCE_REQUIREMENTS.SEPARATELY_OBSERVED_SPEED_GAIN,
      ],
    }),
  }),
  buildDefinition({
    key: 'red_stop_probability',
    unit: CANONICAL_UNITS.PROBABILITY,
    min: 0,
    max: 1,
    default: 1,
    role: 'Probability of stopping at a red opportunity',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.RED_ELIGIBLE,
      channel: EVIDENCE_CHANNELS.STOP_OPPORTUNITY_RESULT,
      minEpisodes: 3,
      requirements: [EVIDENCE_REQUIREMENTS.CERTAIN_RED_DENOMINATOR],
    }),
  }),
  buildDefinition({
    key: 'green_start_delay',
    unit: CANONICAL_UNITS.SECONDS,
    min: 0,
    max: 4,
    default: 0.7,
    role: 'Delay before moving after green',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.GREEN_UNBLOCKED_DEPARTURE,
      channel: EVIDENCE_CHANNELS.DEPARTURE_DELAY,
      minEpisodes: 2,
      requirements: [
        EVIDENCE_REQUIREMENTS.GREEN_UNBLOCKED,
        EVIDENCE_REQUIREMENTS.DEPARTURE_TICKS_AT_120_HZ,
      ],
    }),
  }),
  buildDefinition({
    key: 'red_stop_line_offset',
    unit: CANONICAL_UNITS.METRES,
    min: 0,
    max: 5,
    default: 1,
    role: 'Stop distance before the line',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.RED_ELIGIBLE,
      channel: EVIDENCE_CHANNELS.STOP_OPPORTUNITY_RESULT,
      minEpisodes: 3,
      requirements: [EVIDENCE_REQUIREMENTS.SIGNED_POSITIVE_BEFORE_LINE],
    }),
  }),
  buildDefinition({
    key: 'late_red_brake_threshold',
    unit: CANONICAL_UNITS.SECONDS,
    min: 0.2,
    max: 6,
    default: 2,
    role: 'Braking-initiation horizon at red',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.RED_ELIGIBLE,
      channel: EVIDENCE_CHANNELS.DECELERATION,
      minEpisodes: 3,
      requirements: [EVIDENCE_REQUIREMENTS.SECONDS_HORIZON],
    }),
  }),
  buildDefinition({
    key: 'stop_full_probability',
    unit: CANONICAL_UNITS.PROBABILITY,
    min: 0,
    max: 1,
    default: 1,
    role: 'Probability of a complete stop at STOP',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.STOP_ELIGIBLE,
      channel: EVIDENCE_CHANNELS.STOP_RESULT,
      minEpisodes: 3,
      requirements: [
        EVIDENCE_REQUIREMENTS.FREE_TRAFFIC_PREFIX,
        EVIDENCE_REQUIREMENTS.STOP_LINE_CONTEXT,
        EVIDENCE_REQUIREMENTS.ROLLING_STOP_SEPARATE,
      ],
    }),
  }),
  buildDefinition({
    key: 'stop_dwell_time',
    unit: CANONICAL_UNITS.SECONDS,
    min: 0,
    max: 4,
    default: 1,
    role: 'Duration of a complete stop',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.STOP_ELIGIBLE,
      channel: EVIDENCE_CHANNELS.STOP_RESULT,
      minEpisodes: 3,
      requirements: [EVIDENCE_REQUIREMENTS.MEASURED_DWELL_TICKS],
    }),
  }),
  buildDefinition({
    key: 'stop_line_offset',
    unit: CANONICAL_UNITS.METRES,
    min: 0,
    max: 5,
    default: 1,
    role: 'Stop distance before the STOP line',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.STOP_ELIGIBLE,
      channel: EVIDENCE_CHANNELS.STOP_RESULT,
      minEpisodes: 3,
      requirements: [EVIDENCE_REQUIREMENTS.MEASURED_OFFSET_M],
    }),
  }),
  buildDefinition({
    key: 'yield_time_gap',
    unit: CANONICAL_UNITS.SECONDS,
    min: 0.2,
    max: 8,
    default: 3,
    role: 'Accepted time gap for yielding priority',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.YIELD_OBSERVED_PRIORITY,
      channel: EVIDENCE_CHANNELS.HEADWAY_PAIR,
      minEpisodes: 3,
      requirements: [EVIDENCE_REQUIREMENTS.ACCEPTED_REFUSED_SEPARATION],
    }),
  }),
  buildDefinition({
    key: 'lane_change_front_gap',
    unit: CANONICAL_UNITS.METRES,
    min: 0.5,
    max: 40,
    default: 12,
    role: 'Minimum accepted front gap at initiation',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.LANE_CHANGE_OPTIONAL,
      channel: EVIDENCE_CHANNELS.LANE_CHANGE_RESULT,
      minEpisodes: 3,
      requirements: [
        EVIDENCE_REQUIREMENTS.OPTIONAL_LANE_CHANGE,
        EVIDENCE_REQUIREMENTS.EXCLUDES_ROUTE_REQUIRED,
      ],
    }),
  }),
  buildDefinition({
    key: 'lane_change_back_gap',
    unit: CANONICAL_UNITS.METRES,
    min: 0.5,
    max: 40,
    default: 10,
    role: 'Minimum accepted rear gap at initiation',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.LANE_CHANGE_OPTIONAL,
      channel: EVIDENCE_CHANNELS.LANE_CHANGE_RESULT,
      minEpisodes: 3,
      requirements: [
        EVIDENCE_REQUIREMENTS.OPTIONAL_LANE_CHANGE,
        EVIDENCE_REQUIREMENTS.EXCLUDES_ROUTE_REQUIRED,
      ],
    }),
  }),
  buildDefinition({
    key: 'lane_change_speed_gain',
    unit: CANONICAL_UNITS.MPS,
    min: 0,
    max: 10,
    default: 2,
    role: 'Speed advantage required for an optional change',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.LANE_CHANGE_OPTIONAL,
      channel: EVIDENCE_CHANNELS.LANE_CHANGE_RESULT,
      minEpisodes: 3,
      requirements: [
        EVIDENCE_REQUIREMENTS.OPTIONAL_LANE_CHANGE,
        EVIDENCE_REQUIREMENTS.EXCLUDES_ROUTE_REQUIRED,
      ],
    }),
  }),
  buildDefinition({
    key: 'lane_change_cooldown',
    unit: CANONICAL_UNITS.SECONDS,
    min: 0.5,
    max: 30,
    default: 6,
    role: 'Minimum time between optional lane changes',
    evidence: buildEvidence({
      context: EVIDENCE_CONTEXTS.LANE_CHANGE_OPTIONAL,
      channel: EVIDENCE_CHANNELS.MEASURED_TICK_GAP,
      minEpisodes: 3,
      requirements: [
        EVIDENCE_REQUIREMENTS.OPTIONAL_LANE_CHANGE,
        EVIDENCE_REQUIREMENTS.EXCLUDES_ROUTE_REQUIRED,
        EVIDENCE_REQUIREMENTS.MEASURED_TICK_GAPS,
      ],
    }),
  }),
]);

export const V1_PARAMETER_KEYS = Object.freeze(PARAMETER_DEFINITIONS.map((def) => def.key));

function buildReservedEntry(key) {
  const slot = SLOT_BY_KEY.get(key);
  return Object.freeze({
    key,
    category: slot.category,
    unit: null,
    min: null,
    max: null,
    default: null,
    role: null,
    stage: slot.stage,
    initialLearningTarget: false,
    reserved: true,
    status: PARAMETER_SUPPORT_STATUS.RESERVED,
    implemented: false,
    estimable: false,
    evidence: null,
    safetyCaps: SAFETY_CAPS_BY_KEY.get(key) || NO_SAFETY_CAPS,
  });
}

export const RESERVED_PARAMETER_ENTRIES = Object.freeze(
  PARAMETER_SCHEMA_KEYS
    .filter((key) => SLOT_BY_KEY.get(key).stage === PARAMETER_STAGES.RESERVED)
    .map(buildReservedEntry),
);
export const RESERVED_PARAMETER_KEYS = Object.freeze(
  RESERVED_PARAMETER_ENTRIES.map((entry) => entry.key),
);

const DEFINITION_BY_KEY = new Map(PARAMETER_DEFINITIONS.map((def) => [def.key, def]));
const RESERVED_BY_KEY = new Map(RESERVED_PARAMETER_ENTRIES.map((entry) => [entry.key, entry]));

export const PARAMETER_ENTRIES = Object.freeze(
  PARAMETER_SCHEMA_KEYS.map((key) => DEFINITION_BY_KEY.get(key) || RESERVED_BY_KEY.get(key)),
);

const ENTRY_BY_KEY = new Map(PARAMETER_ENTRIES.map((entry) => [entry.key, entry]));

export const PARAMETER_DEFAULTS = Object.freeze(
  Object.fromEntries(PARAMETER_DEFINITIONS.map((def) => [def.key, def.default])),
);

export const PARAMETER_SCHEMA = Object.freeze({
  schemaVersion: PARAMETER_SCHEMA_VERSION,
  catalogVersion: PARAMETER_CATALOG_VERSION,
  units: PARAMETER_UNITS,
  totalKeys: PARAMETER_TOTAL_KEYS,
  stageCounts: Object.freeze({
    M: V1_PARAMETER_KEY_COUNT,
    R: RESERVED_PARAMETER_KEY_COUNT,
  }),
  keys: PARAMETER_SCHEMA_KEYS,
  categories: PARAMETER_CATEGORIES,
});

export const PARAMETER_CATALOG = Object.freeze({
  schemaVersion: PARAMETER_SCHEMA_VERSION,
  catalogVersion: PARAMETER_CATALOG_VERSION,
  units: PARAMETER_UNITS,
  totalKeys: PARAMETER_TOTAL_KEYS,
  stageCounts: PARAMETER_SCHEMA.stageCounts,
  categories: PARAMETER_CATEGORIES,
  schemaKeys: PARAMETER_SCHEMA_KEYS,
  definitions: PARAMETER_DEFINITIONS,
  reserved: RESERVED_PARAMETER_ENTRIES,
  entries: PARAMETER_ENTRIES,
  defaults: PARAMETER_DEFAULTS,
  safetyCaps: SAFETY_CAP_RULES,
});

/* -------------------------------------------------------------------------- */
/* Base physics boundary: referenced read-only from driver.js, never style    */
/* -------------------------------------------------------------------------- */

const BASE_PHYSICS_CONSTANT_INFO = Object.freeze({
  mass: Object.freeze({ unit: 'kg', meaning: 'Vehicle mass' }),
  wheelbase: Object.freeze({ unit: 'm', meaning: 'Front-to-rear axle distance' }),
  front: Object.freeze({ unit: 'fraction', meaning: 'Static front-axle load fraction' }),
  height: Object.freeze({ unit: 'm', meaning: 'Sprung/load-transfer height parameter' }),
  inertia: Object.freeze({ unit: 'model constant', meaning: 'Yaw response denominator in the bicycle model' }),
  radius: Object.freeze({ unit: 'm', meaning: 'Wheel radius' }),
  final: Object.freeze({ unit: 'ratio', meaning: 'Final drive ratio' }),
  gears: Object.freeze({ unit: 'ratios', meaning: 'Gearbox ratios' }),
  idle: Object.freeze({ unit: 'rpm', meaning: 'Idle engine speed' }),
  shift: Object.freeze({ unit: 'rpm', meaning: 'Upshift reference speed' }),
  red: Object.freeze({ unit: 'rpm', meaning: 'Redline / maximum engine speed' }),
  torque: Object.freeze({ unit: 'N·m', meaning: 'Peak torque scale' }),
  efficiency: Object.freeze({ unit: 'fraction', meaning: 'Drivetrain efficiency' }),
  cda: Object.freeze({ unit: 'm²', meaning: 'Aerodynamic drag area' }),
  traction: Object.freeze({ unit: 'fraction', meaning: 'Driven-axle traction factor' }),
  grip: Object.freeze({ unit: 'coefficient', meaning: 'Tyre grip multiplier (grip × 9.81 m/s²)' }),
  damping: Object.freeze({ unit: 'multiplier', meaning: 'Sprung-mass damping multiplier' }),
  steer: Object.freeze({ unit: 'rad', meaning: 'Maximum steering angle' }),
  shiftTime: Object.freeze({ unit: 's', meaning: 'Gear-change torque interruption' }),
});

export const BASE_PHYSICS_BOUNDARY = Object.freeze({
  source: 'src/sim/driver.js',
  styleCatalog: false,
  styleParameterKeys: Object.freeze([]),
  vehicles: Object.freeze(BASE_VEHICLE_PHYSICS.map((vehicle) => Object.freeze({
    index: vehicle.index,
    id: vehicle.id,
    name: vehicle.name,
    constants: vehicle.spec,
  }))),
  constants: BASE_PHYSICS_CONSTANT_INFO,
});

/* -------------------------------------------------------------------------- */
/* Lookup helpers                                                             */
/* -------------------------------------------------------------------------- */

/** Return the frozen catalog entry (V1 definition or reserved slot) or null. */
export function getParameter(key) {
  if (typeof key !== 'string') return null;
  return ENTRY_BY_KEY.get(key) || null;
}

export function hasParameter(key) {
  return getParameter(key) !== null;
}

export function isV1ParameterKey(key) {
  return typeof key === 'string' && DEFINITION_BY_KEY.has(key);
}

export function isReservedParameterKey(key) {
  return typeof key === 'string' && RESERVED_BY_KEY.has(key);
}

/** Return catalog entries in schema order, optionally filtered by stage. */
export function listParameters(stage) {
  if (stage === undefined) return PARAMETER_ENTRIES;
  if (stage === PARAMETER_STAGES.INITIAL) return PARAMETER_DEFINITIONS;
  if (stage === PARAMETER_STAGES.RESERVED) return RESERVED_PARAMETER_ENTRIES;
  return Object.freeze([]);
}

/** Return frozen support metadata derived from the capability registry. */
export function getParameterSupport(key, capabilities = PARAMETER_CAPABILITY_REGISTRY) {
  if (typeof key !== 'string' || !ENTRY_BY_KEY.has(key)) return null;
  const entry = ENTRY_BY_KEY.get(key);
  return deriveSupport(key, entry.stage, capabilities);
}

export function isParameterImplemented(key, capabilities = PARAMETER_CAPABILITY_REGISTRY) {
  const support = getParameterSupport(key, capabilities);
  return support !== null && support.implemented === true;
}

export function isParameterEstimable(key, capabilities = PARAMETER_CAPABILITY_REGISTRY) {
  const support = getParameterSupport(key, capabilities);
  return support !== null && support.estimable === true;
}

/** Return the planned safety-cap rules applying to a key (frozen, possibly empty). */
export function getSafetyCaps(key) {
  if (typeof key !== 'string') return NO_SAFETY_CAPS;
  return SAFETY_CAPS_BY_KEY.get(key) || NO_SAFETY_CAPS;
}

/* -------------------------------------------------------------------------- */
/* Validation helpers with closed reasons                                     */
/* -------------------------------------------------------------------------- */

/**
 * Validate one key/value (and optionally a unit) against the V1 catalog.
 * Check order mirrors the planned candidate gate: key, stage, unit, finite
 * number, inclusive range. Exact bounds are accepted.
 */
export function validateParameterValue(key, value, options = {}) {
  if (typeof key !== 'string' || !ENTRY_BY_KEY.has(key)) {
    return Object.freeze({
      ok: false,
      reason: PARAMETER_REASONS.KEY_UNKNOWN,
      key: typeof key === 'string' ? key : null,
    });
  }
  const entry = ENTRY_BY_KEY.get(key);
  if (entry.stage !== PARAMETER_STAGES.INITIAL) {
    return Object.freeze({
      ok: false,
      reason: PARAMETER_REASONS.KEY_EXTENSION_STAGE,
      key,
    });
  }
  const opts = options === null || typeof options !== 'object' ? {} : options;
  const unitProvided = Object.prototype.hasOwnProperty.call(opts, 'unit');
  if (opts.requireUnit === true || unitProvided) {
    if (opts.unit !== entry.unit) {
      return Object.freeze({
        ok: false,
        reason: PARAMETER_REASONS.UNIT_MISMATCH,
        key,
        expectedUnit: entry.unit,
        unit: opts.unit === undefined ? null : opts.unit,
      });
    }
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return Object.freeze({
      ok: false,
      reason: PARAMETER_REASONS.VALUE_NOT_FINITE,
      key,
    });
  }
  if (value < entry.min || value > entry.max) {
    return Object.freeze({
      ok: false,
      reason: PARAMETER_REASONS.VALUE_OUT_OF_RANGE,
      key,
      value,
      min: entry.min,
      max: entry.max,
    });
  }
  return Object.freeze({
    ok: true,
    reason: null,
    key,
    value,
    unit: entry.unit,
    min: entry.min,
    max: entry.max,
    stage: entry.stage,
  });
}

/**
 * Atomically validate a non-empty list of `{ key, value, unit? }` entries.
 * Any failing entry rejects the whole set (no partial acceptance).
 */
export function validateParameterAssignments(assignments, options = {}) {
  if (!Array.isArray(assignments) || assignments.length === 0) {
    return Object.freeze({
      ok: false,
      reasons: Object.freeze([PARAMETER_REASONS.ENTRIES_EMPTY]),
      errors: Object.freeze([Object.freeze({ index: -1, reason: PARAMETER_REASONS.ENTRIES_EMPTY })]),
      accepted: Object.freeze([]),
    });
  }
  const requireAllUnits = options !== null && typeof options === 'object' && options.requireUnit === true;
  const seenKeys = new Set();
  const reasonSet = new Set();
  const errors = [];
  const accepted = [];

  for (let index = 0; index < assignments.length; index++) {
    const item = assignments[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(Object.freeze({ index, reason: PARAMETER_REASONS.ENTRY_INVALID }));
      reasonSet.add(PARAMETER_REASONS.ENTRY_INVALID);
      continue;
    }
    const key = item.key;
    let duplicate = false;
    if (typeof key === 'string') {
      if (seenKeys.has(key)) {
        duplicate = true;
        errors.push(Object.freeze({ index, key, reason: PARAMETER_REASONS.DUPLICATE_KEY }));
        reasonSet.add(PARAMETER_REASONS.DUPLICATE_KEY);
      } else {
        seenKeys.add(key);
      }
    }
    const unitProvided = Object.prototype.hasOwnProperty.call(item, 'unit');
    const valueOptions = unitProvided || requireAllUnits
      ? { unit: item.unit, requireUnit: true }
      : {};
    const result = validateParameterValue(key, item.value, valueOptions);
    if (!result.ok) {
      errors.push(Object.freeze({
        index,
        key: typeof key === 'string' ? key : null,
        reason: result.reason,
      }));
      reasonSet.add(result.reason);
    } else if (!duplicate) {
      accepted.push(Object.freeze({ key: result.key, value: result.value, unit: result.unit }));
    }
  }

  if (errors.length > 0) {
    return Object.freeze({
      ok: false,
      reasons: Object.freeze([...reasonSet]),
      errors: Object.freeze(errors),
      accepted: Object.freeze([]),
    });
  }
  return Object.freeze({
    ok: true,
    reasons: Object.freeze([]),
    errors: Object.freeze([]),
    accepted: Object.freeze(accepted),
  });
}

/** Validate schema/catalog version and SI units; refuses newer/unknown versions. */
export function validateCatalogCompatibility(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return Object.freeze({ ok: false, reason: PARAMETER_REASONS.SCHEMA_VERSION_UNSUPPORTED });
  }
  if (input.schemaVersion !== PARAMETER_SCHEMA_VERSION) {
    return Object.freeze({ ok: false, reason: PARAMETER_REASONS.SCHEMA_VERSION_UNSUPPORTED });
  }
  if (input.catalogVersion !== PARAMETER_CATALOG_VERSION) {
    return Object.freeze({ ok: false, reason: PARAMETER_REASONS.CATALOG_VERSION_UNSUPPORTED });
  }
  if (input.units !== PARAMETER_UNITS) {
    return Object.freeze({ ok: false, reason: PARAMETER_REASONS.UNITS_UNSUPPORTED });
  }
  return Object.freeze({
    ok: true,
    reason: null,
    schemaVersion: input.schemaVersion,
    catalogVersion: input.catalogVersion,
    units: input.units,
  });
}

/**
 * Validate a catalog object (schema layout, 24 full M definitions, 56 reserved
 * R slots, evidence semantics, support derivation and safety-cap rules).
 */
export function validateCatalog(catalog, { capabilities = PARAMETER_CAPABILITY_REGISTRY } = {}) {
  const errors = [];
  const add = (code, path) => {
    errors.push(Object.freeze({ code, path }));
  };
  const finish = () => {
    const codes = [...new Set(errors.map((error) => error.code))];
    return Object.freeze({
      ok: errors.length === 0,
      codes: Object.freeze(codes),
      errors: Object.freeze(errors),
    });
  };

  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) {
    add(PARAMETER_CATALOG_ERRORS.CATALOG_INVALID, 'catalog');
    return finish();
  }
  if (catalog.schemaVersion !== PARAMETER_SCHEMA_VERSION) {
    add(PARAMETER_CATALOG_ERRORS.SCHEMA_VERSION_UNSUPPORTED, 'schemaVersion');
  }
  if (catalog.catalogVersion !== PARAMETER_CATALOG_VERSION) {
    add(PARAMETER_CATALOG_ERRORS.CATALOG_VERSION_UNSUPPORTED, 'catalogVersion');
  }
  if (catalog.units !== PARAMETER_UNITS) {
    add(PARAMETER_CATALOG_ERRORS.UNITS_UNSUPPORTED, 'units');
  }

  const slotInfo = new Map();
  if (!Array.isArray(catalog.categories) || catalog.categories.length === 0) {
    add(PARAMETER_CATALOG_ERRORS.SCHEMA_CATEGORY_INVALID, 'categories');
  } else {
    const categoryIds = new Set();
    for (let ci = 0; ci < catalog.categories.length; ci++) {
      const category = catalog.categories[ci];
      if (!category || typeof category !== 'object'
        || typeof category.id !== 'string' || category.id === ''
        || typeof category.label !== 'string' || category.label === ''
        || !Number.isInteger(category.order)) {
        add(PARAMETER_CATALOG_ERRORS.SCHEMA_CATEGORY_INVALID, `categories[${ci}]`);
        continue;
      }
      if (categoryIds.has(category.id)) {
        add(PARAMETER_CATALOG_ERRORS.SCHEMA_CATEGORY_INVALID, `categories[${ci}].id`);
      }
      categoryIds.add(category.id);
      if (!Array.isArray(category.slots) || category.slots.length === 0) {
        add(PARAMETER_CATALOG_ERRORS.SCHEMA_KEY_COUNT_INVALID, `categories[${ci}].slots`);
        continue;
      }
      for (let si = 0; si < category.slots.length; si++) {
        const slot = category.slots[si];
        const path = `categories[${ci}].slots[${si}]`;
        if (!slot || typeof slot !== 'object'
          || typeof slot.key !== 'string' || slot.key === ''
          || (slot.stage !== PARAMETER_STAGES.INITIAL && slot.stage !== PARAMETER_STAGES.RESERVED)) {
          add(PARAMETER_CATALOG_ERRORS.SCHEMA_CATEGORY_INVALID, path);
          continue;
        }
        if (slotInfo.has(slot.key)) {
          add(PARAMETER_CATALOG_ERRORS.SCHEMA_DUPLICATE_KEY, path);
        } else {
          slotInfo.set(slot.key, Object.freeze({ category: category.id, stage: slot.stage }));
        }
      }
    }
  }
  const schemaKeys = [...slotInfo.keys()];
  if (schemaKeys.length !== PARAMETER_TOTAL_KEYS) {
    add(PARAMETER_CATALOG_ERRORS.SCHEMA_KEY_COUNT_INVALID, 'categories');
  }
  const mKeys = schemaKeys.filter((key) => slotInfo.get(key).stage === PARAMETER_STAGES.INITIAL);
  const rKeys = schemaKeys.filter((key) => slotInfo.get(key).stage === PARAMETER_STAGES.RESERVED);
  if (mKeys.length !== V1_PARAMETER_KEY_COUNT || rKeys.length !== RESERVED_PARAMETER_KEY_COUNT) {
    add(PARAMETER_CATALOG_ERRORS.SCHEMA_KEY_COUNT_INVALID, 'stageCounts');
  }

  if (!Array.isArray(catalog.definitions)) {
    add(PARAMETER_CATALOG_ERRORS.DEFINITION_SET_INVALID, 'definitions');
  } else {
    const seenDefinitions = new Set();
    for (let di = 0; di < catalog.definitions.length; di++) {
      const def = catalog.definitions[di];
      const path = `definitions[${di}]`;
      if (!def || typeof def !== 'object' || typeof def.key !== 'string') {
        add(PARAMETER_CATALOG_ERRORS.DEFINITION_SET_INVALID, path);
        continue;
      }
      const slot = slotInfo.get(def.key);
      if (!slot) {
        add(PARAMETER_CATALOG_ERRORS.DEFINITION_KEY_UNKNOWN, path);
        continue;
      }
      if (seenDefinitions.has(def.key)) {
        add(PARAMETER_CATALOG_ERRORS.DEFINITION_KEY_DUPLICATE, path);
      }
      seenDefinitions.add(def.key);
      if (slot.stage !== PARAMETER_STAGES.INITIAL
        || def.stage !== PARAMETER_STAGES.INITIAL
        || def.initialLearningTarget !== true
        || def.reserved !== false) {
        add(PARAMETER_CATALOG_ERRORS.DEFINITION_STAGE_INVALID, path);
      }
      if (def.category !== slot.category) {
        add(PARAMETER_CATALOG_ERRORS.DEFINITION_CATEGORY_MISMATCH, path);
      }
      if (typeof def.unit !== 'string' || !CANONICAL_UNIT_SET.has(def.unit)) {
        add(PARAMETER_CATALOG_ERRORS.DEFINITION_UNIT_INVALID, path);
      }
      const minOk = typeof def.min === 'number' && Number.isFinite(def.min);
      const maxOk = typeof def.max === 'number' && Number.isFinite(def.max);
      if (!minOk || !maxOk || !(def.min < def.max)) {
        add(PARAMETER_CATALOG_ERRORS.DEFINITION_RANGE_INVALID, path);
      }
      if (typeof def.default !== 'number' || !Number.isFinite(def.default)
        || !minOk || !maxOk || def.default < def.min || def.default > def.max) {
        add(PARAMETER_CATALOG_ERRORS.DEFINITION_DEFAULT_OUT_OF_RANGE, path);
      }
      if (typeof def.role !== 'string' || def.role.trim() === '') {
        add(PARAMETER_CATALOG_ERRORS.DEFINITION_ROLE_INVALID, path);
      }
      const evidence = def.evidence;
      let evidenceOk = evidence !== null && typeof evidence === 'object' && !Array.isArray(evidence)
        && EVIDENCE_CONTEXT_SET.has(evidence.context)
        && EVIDENCE_CHANNEL_SET.has(evidence.channel)
        && Number.isInteger(evidence.minEpisodes) && evidence.minEpisodes >= 1;
      if (evidenceOk) {
        const duration = evidence.minDurationSeconds;
        if (!(duration === null
          || (typeof duration === 'number' && Number.isFinite(duration) && duration > 0))) {
          evidenceOk = false;
        } else {
          const expectedTicks = duration === null
            ? null
            : Math.ceil(duration * PARAMETER_TICK_HZ);
          if (evidence.minExposureTicks !== expectedTicks) evidenceOk = false;
        }
        if (!Array.isArray(evidence.requirements)
          || !evidence.requirements.every((token) => EVIDENCE_REQUIREMENT_SET.has(token))) {
          evidenceOk = false;
        }
      }
      if (!evidenceOk) {
        add(PARAMETER_CATALOG_ERRORS.DEFINITION_EVIDENCE_INVALID, path);
      }
      const support = deriveSupport(def.key, PARAMETER_STAGES.INITIAL, capabilities);
      if (def.implemented !== support.implemented
        || def.estimable !== support.estimable
        || def.status !== support.status) {
        add(PARAMETER_CATALOG_ERRORS.DEFINITION_SUPPORT_MISMATCH, path);
      }
      if (!Array.isArray(def.safetyCaps)) {
        add(PARAMETER_CATALOG_ERRORS.SAFETY_CAP_INVALID, `${path}.safetyCaps`);
      }
    }
    if (seenDefinitions.size !== mKeys.length || catalog.definitions.length !== mKeys.length) {
      add(PARAMETER_CATALOG_ERRORS.DEFINITION_SET_INVALID, 'definitions');
    }
    for (const key of mKeys) {
      if (!seenDefinitions.has(key)) {
        add(PARAMETER_CATALOG_ERRORS.DEFINITION_SET_INVALID, `definitions:${key}`);
      }
    }
  }

  if (!Array.isArray(catalog.reserved)) {
    add(PARAMETER_CATALOG_ERRORS.RESERVED_SET_INVALID, 'reserved');
  } else {
    const seenReserved = new Set();
    for (let ri = 0; ri < catalog.reserved.length; ri++) {
      const entry = catalog.reserved[ri];
      const path = `reserved[${ri}]`;
      if (!entry || typeof entry !== 'object' || typeof entry.key !== 'string') {
        add(PARAMETER_CATALOG_ERRORS.RESERVED_SET_INVALID, path);
        continue;
      }
      const slot = slotInfo.get(entry.key);
      if (!slot) {
        add(PARAMETER_CATALOG_ERRORS.RESERVED_KEY_UNKNOWN, path);
        continue;
      }
      if (seenReserved.has(entry.key)) {
        add(PARAMETER_CATALOG_ERRORS.RESERVED_KEY_DUPLICATE, path);
      }
      seenReserved.add(entry.key);
      if (slot.stage !== PARAMETER_STAGES.RESERVED
        || entry.stage !== PARAMETER_STAGES.RESERVED
        || entry.initialLearningTarget !== false
        || entry.reserved !== true
        || entry.status !== PARAMETER_SUPPORT_STATUS.RESERVED) {
        add(PARAMETER_CATALOG_ERRORS.RESERVED_KEY_STAGE_INVALID, path);
      }
      if (entry.category !== slot.category) {
        add(PARAMETER_CATALOG_ERRORS.RESERVED_KEY_CATEGORY_MISMATCH, path);
      }
      if (entry.unit !== null || entry.min !== null || entry.max !== null
        || entry.default !== null || entry.role !== null || entry.evidence !== null) {
        add(PARAMETER_CATALOG_ERRORS.RESERVED_KEY_HAS_VALUES, path);
      }
      if (entry.implemented !== false || entry.estimable !== false) {
        add(PARAMETER_CATALOG_ERRORS.RESERVED_KEY_HAS_VALUES, path);
      }
    }
    if (seenReserved.size !== rKeys.length || catalog.reserved.length !== rKeys.length) {
      add(PARAMETER_CATALOG_ERRORS.RESERVED_SET_INVALID, 'reserved');
    }
    for (const key of rKeys) {
      if (!seenReserved.has(key)) {
        add(PARAMETER_CATALOG_ERRORS.RESERVED_SET_INVALID, `reserved:${key}`);
      }
    }
  }

  if (!Array.isArray(catalog.safetyCaps)) {
    add(PARAMETER_CATALOG_ERRORS.SAFETY_CAP_INVALID, 'safetyCaps');
  } else {
    const capIds = new Set();
    for (let ci = 0; ci < catalog.safetyCaps.length; ci++) {
      const rule = catalog.safetyCaps[ci];
      const path = `safetyCaps[${ci}]`;
      const valid = rule !== null && typeof rule === 'object' && !Array.isArray(rule)
        && typeof rule.id === 'string' && rule.id !== ''
        && Array.isArray(rule.keys) && rule.keys.length > 0
        && rule.keys.every((key) => typeof key === 'string' && slotInfo.has(key))
        && SAFETY_CAP_KIND_SET.has(rule.kind)
        && rule.status === SAFETY_CAP_STATUS.PLANNED_POLICY
        && rule.failClosed === true
        && typeof rule.summary === 'string' && rule.summary !== '';
      if (!valid) {
        add(PARAMETER_CATALOG_ERRORS.SAFETY_CAP_INVALID, path);
      }
      if (rule && typeof rule.id === 'string') {
        if (capIds.has(rule.id)) add(PARAMETER_CATALOG_ERRORS.SAFETY_CAP_INVALID, path);
        capIds.add(rule.id);
      }
    }
  }

  if (!catalog.stageCounts
    || catalog.stageCounts.M !== mKeys.length
    || catalog.stageCounts.R !== rKeys.length) {
    add(PARAMETER_CATALOG_ERRORS.SCHEMA_KEY_COUNT_INVALID, 'stageCounts');
  }
  if (catalog.totalKeys !== schemaKeys.length) {
    add(PARAMETER_CATALOG_ERRORS.SCHEMA_KEY_COUNT_INVALID, 'totalKeys');
  }
  return finish();
}
