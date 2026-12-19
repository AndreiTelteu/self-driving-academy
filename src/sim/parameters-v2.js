/**
 * Versioned V2 driving-style parameter catalog: explicit 80-key extension of
 * the V1 registry (24 unchanged M definitions + 56 documented R definitions)
 * with schemaVersion 2 / catalogVersion 2, validation and estimation boundary.
 *
 * Invariants: pure domain data and helpers; no DOM, renderer, wall clock,
 * randomness, store or runtime composition. The 24 M definitions reuse the
 * exact frozen V1 definition objects; the 56 R definitions publish only the
 * documented proposal units, ranges, defaults and descriptions from
 * Docs/PARAMETERS.md. Every R key remains `RESERVED`, `implemented: false`,
 * `estimable: false`, `learnable: false`, with `evidence: null` and no policy,
 * estimator or physics consumer; catalog defaults are never evidence or
 * confidence. Base vehicle physics constants remain owned by `driver.js` and
 * are referenced read-only through the V1 boundary, never mixed into the
 * style catalog. Validation refuses unknown keys, wrong units, non-finite and
 * out-of-range values with closed reason codes; R keys allow an explicit
 * `RESERVED_UNSET` null marker only when requested.
 *
 * Exports: V2 version/schema/catalog metadata, categories, full definitions,
 * defaults, descriptions, support and boundary data, lookup/listing helpers,
 * value/assignment/catalog compatibility and self-validation helpers, and the
 * closed estimation boundary helpers for reserved V2 keys.
 */
import {
  BASE_PHYSICS_BOUNDARY,
  CANONICAL_UNITS,
  PARAMETER_CAPABILITY_REGISTRY,
  PARAMETER_CATEGORIES,
  PARAMETER_CATALOG_ERRORS,
  PARAMETER_DEFINITIONS,
  PARAMETER_SCHEMA_KEYS,
  PARAMETER_STAGES,
  PARAMETER_SUPPORT_STATUS,
  PARAMETER_TICK_HZ,
  PARAMETER_TOTAL_KEYS,
  PARAMETER_UNITS,
  RESERVED_PARAMETER_KEYS,
  SAFETY_CAP_RULES,
  V1_PARAMETER_KEYS,
  getParameterSupport,
  getSafetyCaps,
} from './parameters.js';

export const PARAMETERS_V2_VERSION = '355-parameters-v2';
export const V2_PARAMETER_SCHEMA_VERSION = 2;
export const V2_PARAMETER_CATALOG_VERSION = 2;
export const V2_PARAMETER_CATALOG_ID = 'shuto-edenfall-parameter-catalog-v2';
export const V2_PARAMETER_UNITS = PARAMETER_UNITS;
export const V2_PARAMETER_TICK_HZ = PARAMETER_TICK_HZ;
export const V2_PARAMETER_TOTAL_KEYS = PARAMETER_TOTAL_KEYS;
export const V2_INITIAL_PARAMETER_KEY_COUNT = V1_PARAMETER_KEYS.length;
export const V2_RESERVED_PARAMETER_KEY_COUNT = RESERVED_PARAMETER_KEYS.length;
export const V2_PARAMETER_CATEGORY_COUNT = PARAMETER_CATEGORIES.length;
export const V2_PARAMETER_SLOTS_PER_CATEGORY = 8;
export const V2_PARAMETER_STAGES = PARAMETER_STAGES;
export const V2_PARAMETER_SUPPORT_STATUS = PARAMETER_SUPPORT_STATUS;

/** Closed V2 validation and estimation refusal reasons. */
export const V2_PARAMETER_REASONS = Object.freeze({
  UNKNOWN_PARAMETER: 'UNKNOWN_PARAMETER',
  UNIT_MISMATCH: 'UNIT_MISMATCH',
  VALUE_NOT_FINITE: 'VALUE_NOT_FINITE',
  VALUE_OUT_OF_RANGE: 'VALUE_OUT_OF_RANGE',
  ENTRY_INVALID: 'ENTRY_INVALID',
  ENTRIES_EMPTY: 'ENTRIES_EMPTY',
  DUPLICATE_KEY: 'DUPLICATE_KEY',
  SCHEMA_VERSION_UNSUPPORTED: 'SCHEMA_VERSION_UNSUPPORTED',
  CATALOG_VERSION_UNSUPPORTED: 'CATALOG_VERSION_UNSUPPORTED',
  UNITS_UNSUPPORTED: 'UNITS_UNSUPPORTED',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
  RESERVED: 'RESERVED',
});

/** Closed equal-or-extra catalog self-validation error codes for V2. */
export const V2_PARAMETER_CATALOG_ERRORS = Object.freeze({
  ...PARAMETER_CATALOG_ERRORS,
  CATALOG_IDENTITY_INVALID: 'CATALOG_IDENTITY_INVALID',
  CATALOG_LAYOUT_INVALID: 'CATALOG_LAYOUT_INVALID',
  V1_DEFINITION_MISMATCH: 'V1_DEFINITION_MISMATCH',
  RESERVED_DEFINITION_INVALID: 'RESERVED_DEFINITION_INVALID',
  RESERVED_DEFINITION_HAS_EVIDENCE: 'RESERVED_DEFINITION_HAS_EVIDENCE',
  RESERVED_SUPPORT_INVALID: 'RESERVED_SUPPORT_INVALID',
});

/** Explicit V1/V2 migration marker tokens from Docs/PERSISTENCE.md §8.3. */
export const V2_MIGRATION_MARKERS = Object.freeze({
  ORIGIN_INHERITED_V1: 'INHERITED_V1',
  ORIGIN_PLAYER_SET: 'PLAYER_SET',
  ORIGIN_DEFAULT: 'DEFAULT',
  ORIGIN_UNSET: 'UNSET',
  REASON_CATALOG_DEFAULT: 'CATALOG_DEFAULT',
  RESERVED_UNSET: 'RESERVED_UNSET',
  STATE_SUPPORTED: 'SUPPORTED',
  STATE_DEFAULT_ONLY: 'DEFAULT_ONLY',
  STATE_RESERVED: 'RESERVED',
});

/** Explicit V1->V2 profile document migration strategies. */
export const V2_MIGRATION_STRATEGIES = Object.freeze({
  CATALOG_DEFAULTS: 'CATALOG_DEFAULTS',
  RESERVED_UNSET: 'RESERVED_UNSET',
});
export const V2_MIGRATION_DEFAULT_STRATEGY = V2_MIGRATION_STRATEGIES.CATALOG_DEFAULTS;

const CANONICAL_UNIT_SET = new Set(Object.values(CANONICAL_UNITS));
const V2_ROLE_VALUES = Object.freeze(['M', 'R']);

/* -------------------------------------------------------------------------- */
/* Documented V2 reserved-key proposal definitions (Docs/PARAMETERS.md)       */
/* -------------------------------------------------------------------------- */

const R_KEY_SPECS = Object.freeze({
  speed_delta_arterial: Object.freeze({
    unit: 'm/s', min: -10, max: 20, default: 0, role: 'Desired difference on arterial roads',
  }),
  cruise_speed_variability: Object.freeze({
    unit: 'm/s', min: 0, max: 3, default: 0.3, role: 'Variability of the cruise target',
  }),
  overtake_speed_bonus: Object.freeze({
    unit: 'm/s', min: 0, max: 10, default: 2, role: 'Additional speed sought during overtaking',
  }),
  cruise_accel_deadband: Object.freeze({
    unit: 'm/s', min: 0.05, max: 2, default: 0.3, role: 'Tolerance band around the cruise target',
  }),
  braking_jerk: Object.freeze({
    unit: 'm/s³', min: 0.2, max: 20, default: 3, role: 'Rate of braking increase',
  }),
  throttle_release_delay: Object.freeze({
    unit: 's', min: 0, max: 3, default: 0.2, role: 'Delay before lifting acceleration',
  }),
  launch_intensity: Object.freeze({
    unit: 'ratio', min: 0, max: 1, default: 0.6, role: 'Preference for strong launches',
  }),
  coasting_bias: Object.freeze({
    unit: 'ratio', min: 0, max: 1, default: 0.4, role: 'Preference for coasting without acceleration',
  }),
  cutin_brake_response: Object.freeze({
    unit: 'ratio', min: 0, max: 1, default: 0.7, role: 'Reaction intensity when another vehicle cuts in',
  }),
  closing_ttc_threshold: Object.freeze({
    unit: 's', min: 0.3, max: 8, default: 3, role: 'Time-to-contact reaction threshold',
  }),
  leader_change_delay: Object.freeze({
    unit: 's', min: 0, max: 2, default: 0.2, role: 'Delay before adopting a new leader',
  }),
  following_hysteresis: Object.freeze({
    unit: 'm', min: 0, max: 5, default: 1, role: 'Tolerance that prevents command oscillation',
  }),
  yellow_stop_probability: Object.freeze({
    unit: 'probability', min: 0, max: 1, default: 0.8, role: 'Probability of stopping at yellow when stopping is feasible',
  }),
  red_run_gap_acceptance: Object.freeze({
    unit: 's', min: 0.1, max: 8, default: 2.5, role: 'Accepted time gap when policy crosses on red',
  }),
  yellow_commit_time: Object.freeze({
    unit: 's', min: 0.2, max: 6, default: 2, role: 'Commitment horizon on yellow',
  }),
  green_launch_acceleration: Object.freeze({
    unit: 'm/s²', min: 0.2, max: 6, default: 1.5, role: 'Acceleration used for a green launch',
  }),
  rolling_stop_speed: Object.freeze({
    unit: 'm/s', min: 0.2, max: 5, default: 1, role: 'Crossing speed when a complete stop is omitted',
  }),
  priority_assertiveness: Object.freeze({
    unit: 'ratio', min: 0, max: 1, default: 0.3, role: 'Preference for claiming a crossing opportunity',
  }),
  allway_stop_patience: Object.freeze({
    unit: 's', min: 0, max: 10, default: 2, role: 'Additional wait at an all-way stop',
  }),
  blocked_intersection_entry_probability: Object.freeze({
    unit: 'probability', min: 0, max: 1, default: 0, role: 'Probability of entering without exit space',
  }),
  lane_change_duration: Object.freeze({
    unit: 's', min: 0.5, max: 5, default: 2, role: 'Preferred maneuver duration',
  }),
  signal_lead_time: Object.freeze({
    unit: 's', min: 0, max: 5, default: 1, role: 'Indicator lead time before the maneuver',
  }),
  signal_use_probability: Object.freeze({
    unit: 'probability', min: 0, max: 1, default: 1, role: 'Probability of using the indicator',
  }),
  pass_on_right_probability: Object.freeze({
    unit: 'probability', min: 0, max: 1, default: 0, role: 'Preference for overtaking on the right where the map permits it',
  }),
  lane_center_offset: Object.freeze({
    unit: 'm', min: -1, max: 1, default: 0, role: 'Preferred displacement from lane center',
  }),
  steering_response_time: Object.freeze({
    unit: 's', min: 0.05, max: 1.5, default: 0.3, role: 'Response time of commanded steering',
  }),
  steering_rate_limit: Object.freeze({
    unit: 'rad/s', min: 0.1, max: 4, default: 1, role: 'Preferred steering-rate limit',
  }),
  turn_entry_speed: Object.freeze({
    unit: 'm/s', min: 1, max: 18, default: 5, role: 'Preferred corner entry speed',
  }),
  turn_exit_acceleration: Object.freeze({
    unit: 'm/s²', min: 0.2, max: 6, default: 1.5, role: 'Preferred corner exit acceleration',
  }),
  corner_cutting_bias: Object.freeze({
    unit: 'ratio', min: 0, max: 1, default: 0, role: 'Preference for shortening the corner line',
  }),
  lateral_clearance: Object.freeze({
    unit: 'm', min: 0.1, max: 3, default: 0.8, role: 'Desired lateral clearance from obstacles',
  }),
  lateral_correction_deadband: Object.freeze({
    unit: 'm', min: 0, max: 0.6, default: 0.1, role: 'Tolerance for lateral deviation',
  }),
  route_time_weight: Object.freeze({
    unit: 'weight', min: 0, max: 1, default: 0.6, role: 'Preference for short duration',
  }),
  route_distance_weight: Object.freeze({
    unit: 'weight', min: 0, max: 1, default: 0.3, role: 'Preference for short distance',
  }),
  route_turn_penalty: Object.freeze({
    unit: 's/turn', min: 0, max: 20, default: 2, role: 'Perceived cost of a turn',
  }),
  route_signal_penalty: Object.freeze({
    unit: 's/signal', min: 0, max: 60, default: 5, role: 'Perceived cost of a traffic signal',
  }),
  route_congestion_penalty: Object.freeze({
    unit: 'ratio', min: 0, max: 2, default: 0.5, role: 'Sensitivity to congestion',
  }),
  reroute_patience: Object.freeze({
    unit: 's', min: 2, max: 120, default: 20, role: 'Wait before rerouting',
  }),
  u_turn_willingness: Object.freeze({
    unit: 'probability', min: 0, max: 1, default: 0, role: 'Willingness to make a U-turn in modeled contexts',
  }),
  reverse_recovery_duration: Object.freeze({
    unit: 's', min: 0, max: 8, default: 2, role: 'Preferred reversing duration during recovery',
  }),
  pedestrian_yield_probability: Object.freeze({
    unit: 'probability', min: 0, max: 1, default: 1, role: 'Probability of yielding at a relevant opportunity',
  }),
  pedestrian_clearance: Object.freeze({
    unit: 'm', min: 0.1, max: 6, default: 2, role: 'Desired clearance from a pedestrian',
  }),
  hazard_reaction_delay: Object.freeze({
    unit: 's', min: 0, max: 3, default: 0.5, role: 'Delay to a hazard stimulus',
  }),
  obstacle_clearance: Object.freeze({
    unit: 'm', min: 0.1, max: 4, default: 1, role: 'Desired clearance from an obstacle',
  }),
  emergency_brake_intensity: Object.freeze({
    unit: 'ratio', min: 0, max: 1, default: 1, role: 'Fraction of emergency braking capability',
  }),
  evasive_steer_willingness: Object.freeze({
    unit: 'probability', min: 0, max: 1, default: 0.3, role: 'Willingness to make an evasive steer',
  }),
  crosswalk_approach_speed: Object.freeze({
    unit: 'm/s', min: 0.5, max: 15, default: 5, role: 'Approach speed to a crosswalk',
  }),
  horn_use_probability: Object.freeze({
    unit: 'probability', min: 0, max: 1, default: 0.1, role: 'Probability of using the horn at a defined opportunity',
  }),
  pickup_approach_speed: Object.freeze({
    unit: 'm/s', min: 0.5, max: 8, default: 3, role: 'Approach speed to pickup',
  }),
  pickup_curb_distance: Object.freeze({
    unit: 'm', min: 0.1, max: 2, default: 0.5, role: 'Preferred distance from the curb at pickup',
  }),
  pickup_stop_precision: Object.freeze({
    unit: 'm', min: 0.2, max: 5, default: 1, role: 'Stopping-position tolerance',
  }),
  pickup_dwell_time: Object.freeze({
    unit: 's', min: 1, max: 10, default: 3, role: 'Preferred dwell at pickup',
  }),
  dropoff_approach_speed: Object.freeze({
    unit: 'm/s', min: 0.5, max: 8, default: 3, role: 'Approach speed to dropoff',
  }),
  dropoff_curb_distance: Object.freeze({
    unit: 'm', min: 0.1, max: 2, default: 0.5, role: 'Preferred distance from the curb at dropoff',
  }),
  occupied_acceleration_scale: Object.freeze({
    unit: 'ratio', min: 0.3, max: 1.5, default: 0.85, role: 'Acceleration modifier with a passenger',
  }),
  occupied_lateral_accel_scale: Object.freeze({
    unit: 'ratio', min: 0.3, max: 1.5, default: 0.85, role: 'Lateral-acceleration modifier with a passenger',
  }),
});

const SLOT_BY_KEY = new Map();
for (const category of PARAMETER_CATEGORIES) {
  for (const slot of category.slots) {
    SLOT_BY_KEY.set(slot.key, Object.freeze({ category: category.id, stage: slot.stage }));
  }
}

function buildV2ReservedDefinition(key) {
  const slot = SLOT_BY_KEY.get(key);
  const spec = R_KEY_SPECS[key];
  if (!slot || slot.stage !== PARAMETER_STAGES.RESERVED || !spec) {
    throw new Error(`Missing documented V2 reserved definition for "${key}"`);
  }
  return Object.freeze({
    key,
    category: slot.category,
    unit: spec.unit,
    min: spec.min,
    max: spec.max,
    default: spec.default,
    role: spec.role,
    description: spec.role,
    stage: PARAMETER_STAGES.RESERVED,
    initialLearningTarget: false,
    reserved: true,
    status: PARAMETER_SUPPORT_STATUS.RESERVED,
    implemented: false,
    estimable: false,
    learnable: false,
    evidence: null,
    safetyCaps: getSafetyCaps(key),
  });
}

export const V2_RESERVED_PARAMETER_KEYS = Object.freeze([...RESERVED_PARAMETER_KEYS]);
export const V2_INITIAL_PARAMETER_KEYS = Object.freeze([...V1_PARAMETER_KEYS]);
export const V2_PARAMETER_SCHEMA_KEYS = Object.freeze([...PARAMETER_SCHEMA_KEYS]);

const RESERVED_DEFINITION_BY_KEY = new Map(
  V2_RESERVED_PARAMETER_KEYS.map((key) => [key, buildV2ReservedDefinition(key)]),
);
const V1_DEFINITION_BY_KEY = new Map(PARAMETER_DEFINITIONS.map((definition) => [definition.key, definition]));

export const V2_RESERVED_PARAMETER_DEFINITIONS = Object.freeze(
  V2_RESERVED_PARAMETER_KEYS.map((key) => RESERVED_DEFINITION_BY_KEY.get(key)),
);

export const V2_PARAMETER_DEFINITIONS = Object.freeze(
  V2_PARAMETER_SCHEMA_KEYS.map((key) => V1_DEFINITION_BY_KEY.get(key) || RESERVED_DEFINITION_BY_KEY.get(key)),
);

const V2_ENTRY_BY_KEY = new Map(V2_PARAMETER_DEFINITIONS.map((definition) => [definition.key, definition]));

export const V2_PARAMETER_KEYS = V2_PARAMETER_SCHEMA_KEYS;

export const V2_PARAMETER_DEFAULTS = Object.freeze(
  Object.fromEntries(V2_PARAMETER_DEFINITIONS.map((definition) => [definition.key, definition.default])),
);

export const V2_PARAMETER_DESCRIPTIONS = Object.freeze(
  Object.fromEntries(V2_PARAMETER_DEFINITIONS.map((definition) => [definition.key, definition.role])),
);

const V2_CAPABILITY_REGISTRY_ENTRIES = V2_INITIAL_PARAMETER_KEYS.map((key) => [
  key,
  PARAMETER_CAPABILITY_REGISTRY[key],
]);

/** Only the unchanged 24 V1 M keys have capability entries; no R capability. */
export const V2_PARAMETER_CAPABILITY_REGISTRY = Object.freeze(
  Object.fromEntries(V2_CAPABILITY_REGISTRY_ENTRIES),
);

function deriveV2Support(key, stage, capabilities = V2_PARAMETER_CAPABILITY_REGISTRY) {
  if (stage !== PARAMETER_STAGES.INITIAL) {
    return Object.freeze({
      key,
      status: PARAMETER_SUPPORT_STATUS.RESERVED,
      implemented: false,
      estimable: false,
      learnable: false,
      reserved: true,
      stage: PARAMETER_STAGES.RESERVED,
    });
  }
  const capability = capabilities && typeof capabilities === 'object' ? capabilities[key] : null;
  const implemented = Boolean(capability && capability.implemented === true);
  const estimable = Boolean(capability && capability.estimable === true);
  let status = implemented ? PARAMETER_SUPPORT_STATUS.SUPPORTED : PARAMETER_SUPPORT_STATUS.UNSUPPORTED;
  if (capability && capability.status === PARAMETER_SUPPORT_STATUS.FIXED) {
    status = PARAMETER_SUPPORT_STATUS.FIXED;
  }
  return Object.freeze({
    key,
    status,
    implemented,
    estimable,
    learnable: false,
    reserved: false,
    stage: PARAMETER_STAGES.INITIAL,
  });
}

export const V2_PARAMETER_SUPPORT = Object.freeze(
  Object.fromEntries(V2_PARAMETER_DEFINITIONS.map((definition) => [
    definition.key,
    deriveV2Support(definition.key, definition.stage),
  ])),
);

export const V2_PARAMETER_BOUNDARY = Object.freeze({
  version: PARAMETERS_V2_VERSION,
  v1RegistrySource: 'src/sim/parameters.js',
  v1SchemaVersion: 1,
  v1CatalogVersion: 1,
  v1DefinitionCount: V2_INITIAL_PARAMETER_KEYS.length,
  v2ReservedDefinitionCount: V2_RESERVED_PARAMETER_KEYS.length,
  v1DefinitionsReusedUnchanged: true,
  v1Keys: V2_INITIAL_PARAMETER_KEYS,
  reservedKeys: V2_RESERVED_PARAMETER_KEYS,
  implementedReservedKeys: Object.freeze([]),
  estimableReservedKeys: Object.freeze([]),
  learnableKeys: Object.freeze([]),
  policyConsumersForReservedKeys: Object.freeze([]),
  v1EstimatorCoverage: V2_INITIAL_PARAMETER_KEYS,
  v2EstimatorsImplemented: false,
  reservedDefaultsUsedAsEvidence: false,
  reservedDefaultsUsedByPhysics: false,
  basePhysicsSource: BASE_PHYSICS_BOUNDARY.source,
  basePhysicsStyleCatalog: BASE_PHYSICS_BOUNDARY.styleCatalog,
  basePhysicsStyleParameterKeys: BASE_PHYSICS_BOUNDARY.styleParameterKeys,
  basePhysicsIsSeparate: true,
  v1StoredRowsRewrittenInPlace: false,
  v1ProfileValuesRewrittenInPlace: false,
  liveWiring: false,
});

export const V2_PARAMETER_SCHEMA = Object.freeze({
  schemaVersion: V2_PARAMETER_SCHEMA_VERSION,
  catalogVersion: V2_PARAMETER_CATALOG_VERSION,
  catalogId: V2_PARAMETER_CATALOG_ID,
  units: V2_PARAMETER_UNITS,
  tickHz: V2_PARAMETER_TICK_HZ,
  totalKeys: V2_PARAMETER_TOTAL_KEYS,
  categoryCount: V2_PARAMETER_CATEGORY_COUNT,
  slotsPerCategory: V2_PARAMETER_SLOTS_PER_CATEGORY,
  layout: '10 categories x 8 slots',
  stageCounts: Object.freeze({
    M: V2_INITIAL_PARAMETER_KEY_COUNT,
    R: V2_RESERVED_PARAMETER_KEY_COUNT,
  }),
  keys: V2_PARAMETER_SCHEMA_KEYS,
  categories: PARAMETER_CATEGORIES,
});

export const V2_PARAMETER_CATALOG = Object.freeze({
  version: PARAMETERS_V2_VERSION,
  id: V2_PARAMETER_CATALOG_ID,
  schemaVersion: V2_PARAMETER_SCHEMA_VERSION,
  catalogVersion: V2_PARAMETER_CATALOG_VERSION,
  units: V2_PARAMETER_UNITS,
  totalKeys: V2_PARAMETER_TOTAL_KEYS,
  categoryCount: V2_PARAMETER_CATEGORY_COUNT,
  slotsPerCategory: V2_PARAMETER_SLOTS_PER_CATEGORY,
  stageCounts: V2_PARAMETER_SCHEMA.stageCounts,
  categories: PARAMETER_CATEGORIES,
  schemaKeys: V2_PARAMETER_SCHEMA_KEYS,
  keys: V2_PARAMETER_KEYS,
  definitions: V2_PARAMETER_DEFINITIONS,
  entries: V2_PARAMETER_DEFINITIONS,
  v1Definitions: PARAMETER_DEFINITIONS,
  v1Keys: V2_INITIAL_PARAMETER_KEYS,
  initialKeys: V2_INITIAL_PARAMETER_KEYS,
  reservedDefinitions: V2_RESERVED_PARAMETER_DEFINITIONS,
  reservedKeys: V2_RESERVED_PARAMETER_KEYS,
  defaults: V2_PARAMETER_DEFAULTS,
  descriptions: V2_PARAMETER_DESCRIPTIONS,
  support: V2_PARAMETER_SUPPORT,
  capabilityRegistry: V2_PARAMETER_CAPABILITY_REGISTRY,
  safetyCaps: SAFETY_CAP_RULES,
  boundary: V2_PARAMETER_BOUNDARY,
  migrationMarkers: V2_MIGRATION_MARKERS,
  migrationStrategies: V2_MIGRATION_STRATEGIES,
});

/* -------------------------------------------------------------------------- */
/* Lookup helpers                                                             */
/* -------------------------------------------------------------------------- */

/** Return the frozen V2 catalog definition for any of the 80 keys or null. */
export function getParameterV2(key) {
  if (typeof key !== 'string') return null;
  return V2_ENTRY_BY_KEY.get(key) || null;
}

export function hasParameterV2(key) {
  return getParameterV2(key) !== null;
}

export function isV2ParameterKey(key) {
  return typeof key === 'string' && V2_ENTRY_BY_KEY.has(key);
}

export function isV2InitialKey(key) {
  if (typeof key !== 'string') return false;
  const definition = V2_ENTRY_BY_KEY.get(key);
  return definition !== undefined && definition.stage === PARAMETER_STAGES.INITIAL;
}

export function isV2ReservedKey(key) {
  if (typeof key !== 'string') return false;
  const definition = V2_ENTRY_BY_KEY.get(key);
  return definition !== undefined && definition.stage === PARAMETER_STAGES.RESERVED;
}

/** Return V2 entries in schema order, optionally filtered by stage M/R. */
export function listParametersV2(stage) {
  if (stage === undefined) return V2_PARAMETER_DEFINITIONS;
  if (stage === PARAMETER_STAGES.INITIAL) {
    return Object.freeze(V2_PARAMETER_DEFINITIONS.filter((definition) => definition.stage === PARAMETER_STAGES.INITIAL));
  }
  if (stage === PARAMETER_STAGES.RESERVED) return V2_RESERVED_PARAMETER_DEFINITIONS;
  return Object.freeze([]);
}

/** Return frozen V2 support metadata; reserved keys are always RESERVED. */
export function getParameterV2Support(key, capabilities = V2_PARAMETER_CAPABILITY_REGISTRY) {
  if (typeof key !== 'string') return null;
  const definition = V2_ENTRY_BY_KEY.get(key);
  if (!definition) return null;
  return deriveV2Support(key, definition.stage, capabilities);
}

export function isV2ParameterImplemented(key, capabilities = V2_PARAMETER_CAPABILITY_REGISTRY) {
  const support = getParameterV2Support(key, capabilities);
  return support !== null && support.implemented === true;
}

export function isV2ParameterEstimable(key, capabilities = V2_PARAMETER_CAPABILITY_REGISTRY) {
  const support = getParameterV2Support(key, capabilities);
  return support !== null && support.estimable === true;
}

/** No V2/V1 catalog key is learnable in the current base. */
export function isV2ParameterLearnable(key) {
  const definition = getParameterV2(key);
  return definition !== null && definition.learnable === true;
}

export function getParameterV2SafetyCaps(key) {
  if (typeof key !== 'string') return getSafetyCaps(null);
  return getSafetyCaps(key);
}

export function getParameterV2Description(key) {
  const definition = getParameterV2(key);
  return definition ? definition.role : null;
}

/* -------------------------------------------------------------------------- */
/* Validation helpers with closed reasons                                     */
/* -------------------------------------------------------------------------- */

/**
 * Validate one key/value (and optionally a unit) against the V2 catalog.
 * Order: key, unit, finite number, inclusive range. R keys validate against
 * their documented proposal unit/range but remain RESERVED/unimplemented; a
 * null `RESERVED_UNSET` marker is accepted only when `options.allowUnset: true`.
 */
export function validateParameterValueV2(key, value, options = {}) {
  if (typeof key !== 'string' || !V2_ENTRY_BY_KEY.has(key)) {
    return Object.freeze({
      ok: false,
      reason: V2_PARAMETER_REASONS.UNKNOWN_PARAMETER,
      key: typeof key === 'string' ? key : null,
    });
  }
  const definition = V2_ENTRY_BY_KEY.get(key);
  const opts = options === null || typeof options !== 'object' || Array.isArray(options) ? {} : options;
  const unitProvided = Object.prototype.hasOwnProperty.call(opts, 'unit');
  if (opts.requireUnit === true || unitProvided) {
    if (opts.unit !== definition.unit) {
      return Object.freeze({
        ok: false,
        reason: V2_PARAMETER_REASONS.UNIT_MISMATCH,
        key,
        expectedUnit: definition.unit,
        unit: opts.unit === undefined ? null : opts.unit,
      });
    }
  }
  if (value === null && opts.allowUnset === true && definition.stage === PARAMETER_STAGES.RESERVED) {
    return Object.freeze({
      ok: true,
      reason: null,
      key,
      value: null,
      unit: definition.unit,
      stage: definition.stage,
      status: definition.status,
      implementationStatus: definition.status,
      implemented: false,
      estimable: false,
      learnable: false,
      unset: true,
      marker: V2_MIGRATION_MARKERS.RESERVED_UNSET,
    });
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return Object.freeze({
      ok: false,
      reason: V2_PARAMETER_REASONS.VALUE_NOT_FINITE,
      key,
    });
  }
  if (value < definition.min || value > definition.max) {
    return Object.freeze({
      ok: false,
      reason: V2_PARAMETER_REASONS.VALUE_OUT_OF_RANGE,
      key,
      value,
      min: definition.min,
      max: definition.max,
    });
  }
  return Object.freeze({
    ok: true,
    reason: null,
    key,
    value,
    unit: definition.unit,
    min: definition.min,
    max: definition.max,
    stage: definition.stage,
    status: definition.status,
    implemented: definition.implemented,
    estimable: definition.estimable,
    learnable: false,
  });
}

/** Atomically validate a non-empty list of `{ key, value, unit? }` V2 entries. */
export function validateParameterAssignmentsV2(assignments, options = {}) {
  if (!Array.isArray(assignments) || assignments.length === 0) {
    return Object.freeze({
      ok: false,
      reasons: Object.freeze([V2_PARAMETER_REASONS.ENTRIES_EMPTY]),
      errors: Object.freeze([Object.freeze({ index: -1, reason: V2_PARAMETER_REASONS.ENTRIES_EMPTY })]),
      accepted: Object.freeze([]),
    });
  }
  const opts = options !== null && typeof options === 'object' ? options : {};
  const requireAllUnits = opts.requireUnit === true;
  const seenKeys = new Set();
  const reasonSet = new Set();
  const errors = [];
  const accepted = [];

  for (let index = 0; index < assignments.length; index += 1) {
    const item = assignments[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(Object.freeze({ index, reason: V2_PARAMETER_REASONS.ENTRY_INVALID }));
      reasonSet.add(V2_PARAMETER_REASONS.ENTRY_INVALID);
      continue;
    }
    const key = item.key;
    let duplicate = false;
    if (typeof key === 'string') {
      if (seenKeys.has(key)) {
        duplicate = true;
        errors.push(Object.freeze({ index, key, reason: V2_PARAMETER_REASONS.DUPLICATE_KEY }));
        reasonSet.add(V2_PARAMETER_REASONS.DUPLICATE_KEY);
      } else {
        seenKeys.add(key);
      }
    }
    const unitProvided = Object.prototype.hasOwnProperty.call(item, 'unit');
    const valueOptions = { ...opts };
    if (unitProvided || requireAllUnits) {
      valueOptions.requireUnit = true;
      valueOptions.unit = item.unit;
    }
    const result = validateParameterValueV2(key, item.value, valueOptions);
    if (!result.ok) {
      errors.push(Object.freeze({
        index,
        key: typeof key === 'string' ? key : null,
        reason: result.reason,
      }));
      reasonSet.add(result.reason);
    } else if (!duplicate) {
      accepted.push(Object.freeze({
        key: result.key,
        value: result.value,
        unit: result.unit,
        unset: result.unset === true,
      }));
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

/** Validate V2 schema/catalog version axes and SI units; refuses V1/mixed. */
export function validateV2CatalogCompatibility(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return Object.freeze({ ok: false, reason: V2_PARAMETER_REASONS.SCHEMA_VERSION_UNSUPPORTED });
  }
  if (input.schemaVersion !== V2_PARAMETER_SCHEMA_VERSION) {
    return Object.freeze({ ok: false, reason: V2_PARAMETER_REASONS.SCHEMA_VERSION_UNSUPPORTED });
  }
  if (input.catalogVersion !== V2_PARAMETER_CATALOG_VERSION) {
    return Object.freeze({ ok: false, reason: V2_PARAMETER_REASONS.CATALOG_VERSION_UNSUPPORTED });
  }
  if (input.units !== V2_PARAMETER_UNITS) {
    return Object.freeze({ ok: false, reason: V2_PARAMETER_REASONS.UNITS_UNSUPPORTED });
  }
  return Object.freeze({
    ok: true,
    reason: null,
    schemaVersion: input.schemaVersion,
    catalogVersion: input.catalogVersion,
    units: input.units,
  });
}

function stableSerialize(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (type === 'boolean' || type === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  if (type === 'object') {
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key])}`).join(',')}}`;
  }
  return 'null';
}

/**
 * Self-validate a V2 catalog object: identity/version axes, 10 x 8 slot layout,
 * 80 keys (24 unchanged V1 M definitions + 56 complete RESERVED R definitions)
 * and support/evidence invariants. Uses closed catalog error codes.
 */
export function validateCatalogV2(catalog) {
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
    add(V2_PARAMETER_CATALOG_ERRORS.CATALOG_INVALID, 'catalog');
    return finish();
  }
  if (catalog.id !== V2_PARAMETER_CATALOG_ID) {
    add(V2_PARAMETER_CATALOG_ERRORS.CATALOG_IDENTITY_INVALID, 'id');
  }
  if (catalog.schemaVersion !== V2_PARAMETER_SCHEMA_VERSION) {
    add(V2_PARAMETER_CATALOG_ERRORS.SCHEMA_VERSION_UNSUPPORTED, 'schemaVersion');
  }
  if (catalog.catalogVersion !== V2_PARAMETER_CATALOG_VERSION) {
    add(V2_PARAMETER_CATALOG_ERRORS.CATALOG_VERSION_UNSUPPORTED, 'catalogVersion');
  }
  if (catalog.units !== V2_PARAMETER_UNITS) {
    add(V2_PARAMETER_CATALOG_ERRORS.UNITS_UNSUPPORTED, 'units');
  }
  if (catalog.totalKeys !== V2_PARAMETER_TOTAL_KEYS) {
    add(V2_PARAMETER_CATALOG_ERRORS.SCHEMA_KEY_COUNT_INVALID, 'totalKeys');
  }
  if (catalog.categoryCount !== V2_PARAMETER_CATEGORY_COUNT
    || catalog.slotsPerCategory !== V2_PARAMETER_SLOTS_PER_CATEGORY) {
    add(V2_PARAMETER_CATALOG_ERRORS.CATALOG_LAYOUT_INVALID, 'layout');
  }

  const slotInfo = new Map();
  const slotOrder = [];
  if (!Array.isArray(catalog.categories) || catalog.categories.length === 0) {
    add(V2_PARAMETER_CATALOG_ERRORS.SCHEMA_CATEGORY_INVALID, 'categories');
  } else {
    if (catalog.categories.length !== V2_PARAMETER_CATEGORY_COUNT) {
      add(V2_PARAMETER_CATALOG_ERRORS.CATALOG_LAYOUT_INVALID, 'categories');
    }
    const categoryIds = new Set();
    for (let ci = 0; ci < catalog.categories.length; ci += 1) {
      const category = catalog.categories[ci];
      if (!category || typeof category !== 'object'
        || typeof category.id !== 'string' || category.id === ''
        || typeof category.label !== 'string' || category.label === ''
        || !Number.isInteger(category.order)) {
        add(V2_PARAMETER_CATALOG_ERRORS.SCHEMA_CATEGORY_INVALID, `categories[${ci}]`);
        continue;
      }
      if (categoryIds.has(category.id)) {
        add(V2_PARAMETER_CATALOG_ERRORS.SCHEMA_CATEGORY_INVALID, `categories[${ci}].id`);
      }
      categoryIds.add(category.id);
      if (!Array.isArray(category.slots) || category.slots.length !== V2_PARAMETER_SLOTS_PER_CATEGORY) {
        add(V2_PARAMETER_CATALOG_ERRORS.CATALOG_LAYOUT_INVALID, `categories[${ci}].slots`);
        if (!Array.isArray(category.slots) || category.slots.length === 0) continue;
      }
      for (let si = 0; si < category.slots.length; si += 1) {
        const slot = category.slots[si];
        const path = `categories[${ci}].slots[${si}]`;
        if (!slot || typeof slot !== 'object'
          || typeof slot.key !== 'string' || slot.key === ''
          || !V2_ROLE_VALUES.includes(slot.stage)) {
          add(V2_PARAMETER_CATALOG_ERRORS.SCHEMA_CATEGORY_INVALID, path);
          continue;
        }
        if (slotInfo.has(slot.key)) {
          add(V2_PARAMETER_CATALOG_ERRORS.SCHEMA_DUPLICATE_KEY, path);
        } else {
          slotInfo.set(slot.key, Object.freeze({ category: category.id, stage: slot.stage }));
          slotOrder.push(slot.key);
        }
      }
    }
  }
  if (slotOrder.length !== V2_PARAMETER_TOTAL_KEYS) {
    add(V2_PARAMETER_CATALOG_ERRORS.SCHEMA_KEY_COUNT_INVALID, 'categories');
  }
  const mKeys = slotOrder.filter((key) => slotInfo.get(key).stage === PARAMETER_STAGES.INITIAL);
  const rKeys = slotOrder.filter((key) => slotInfo.get(key).stage === PARAMETER_STAGES.RESERVED);
  if (mKeys.length !== V2_INITIAL_PARAMETER_KEY_COUNT
    || rKeys.length !== V2_RESERVED_PARAMETER_KEY_COUNT) {
    add(V2_PARAMETER_CATALOG_ERRORS.SCHEMA_KEY_COUNT_INVALID, 'stageCounts');
  }
  if (!Array.isArray(catalog.schemaKeys) || catalog.schemaKeys.length !== slotOrder.length) {
    add(V2_PARAMETER_CATALOG_ERRORS.SCHEMA_KEY_COUNT_INVALID, 'schemaKeys');
  } else {
    for (let index = 0; index < slotOrder.length; index += 1) {
      if (catalog.schemaKeys[index] !== slotOrder[index]) {
        add(V2_PARAMETER_CATALOG_ERRORS.SCHEMA_KEY_COUNT_INVALID, `schemaKeys[${index}]`);
        break;
      }
    }
  }

  if (!Array.isArray(catalog.definitions)) {
    add(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_SET_INVALID, 'definitions');
  } else {
    const seen = new Set();
    for (let di = 0; di < catalog.definitions.length; di += 1) {
      const definition = catalog.definitions[di];
      const path = `definitions[${di}]`;
      if (!definition || typeof definition !== 'object' || typeof definition.key !== 'string') {
        add(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_SET_INVALID, path);
        continue;
      }
      const slot = slotInfo.get(definition.key);
      if (!slot) {
        add(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_KEY_UNKNOWN, path);
        continue;
      }
      if (seen.has(definition.key)) {
        add(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_KEY_DUPLICATE, path);
      }
      seen.add(definition.key);
      if (definition.category !== slot.category) {
        add(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_CATEGORY_MISMATCH, path);
      }
      if (slot.stage === PARAMETER_STAGES.INITIAL) {
        if (definition.stage !== PARAMETER_STAGES.INITIAL) {
          add(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_STAGE_INVALID, path);
        }
        const v1Definition = V1_DEFINITION_BY_KEY.get(definition.key);
        if (!v1Definition || stableSerialize(definition) !== stableSerialize(v1Definition)) {
          add(V2_PARAMETER_CATALOG_ERRORS.V1_DEFINITION_MISMATCH, path);
        }
      } else {
        if (definition.stage !== PARAMETER_STAGES.RESERVED
          || definition.initialLearningTarget !== false
          || definition.reserved !== true) {
          add(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_STAGE_INVALID, path);
        }
        if (typeof definition.unit !== 'string' || !CANONICAL_UNIT_SET.has(definition.unit)) {
          add(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_UNIT_INVALID, path);
        }
        const minOk = typeof definition.min === 'number' && Number.isFinite(definition.min);
        const maxOk = typeof definition.max === 'number' && Number.isFinite(definition.max);
        if (!minOk || !maxOk || !(definition.min < definition.max)) {
          add(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_RANGE_INVALID, path);
        }
        if (typeof definition.default !== 'number' || !Number.isFinite(definition.default)
          || !minOk || !maxOk || definition.default < definition.min || definition.default > definition.max) {
          add(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_DEFAULT_OUT_OF_RANGE, path);
        }
        if (typeof definition.role !== 'string' || definition.role.trim() === ''
          || typeof definition.description !== 'string' || definition.description !== definition.role) {
          add(V2_PARAMETER_CATALOG_ERRORS.RESERVED_DEFINITION_INVALID, path);
        }
        if (definition.evidence !== null) {
          add(V2_PARAMETER_CATALOG_ERRORS.RESERVED_DEFINITION_HAS_EVIDENCE, path);
        }
        if (definition.status !== PARAMETER_SUPPORT_STATUS.RESERVED
          || definition.implemented !== false
          || definition.estimable !== false
          || definition.learnable !== false) {
          add(V2_PARAMETER_CATALOG_ERRORS.RESERVED_SUPPORT_INVALID, path);
        }
        if (!Array.isArray(definition.safetyCaps)) {
          add(V2_PARAMETER_CATALOG_ERRORS.SAFETY_CAP_INVALID, `${path}.safetyCaps`);
        }
      }
    }
    if (seen.size !== slotOrder.length || catalog.definitions.length !== slotOrder.length) {
      add(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_SET_INVALID, 'definitions');
    }
    for (const key of slotOrder) {
      if (!seen.has(key)) {
        add(V2_PARAMETER_CATALOG_ERRORS.DEFINITION_SET_INVALID, `definitions:${key}`);
      }
    }
  }

  if (!catalog.stageCounts
    || catalog.stageCounts.M !== mKeys.length
    || catalog.stageCounts.R !== rKeys.length) {
    add(V2_PARAMETER_CATALOG_ERRORS.SCHEMA_KEY_COUNT_INVALID, 'stageCounts');
  }
  return finish();
}

/* -------------------------------------------------------------------------- */
/* Estimation boundary: R keys are reserved/unimplemented/not estimable       */
/* -------------------------------------------------------------------------- */

export const V2_ESTIMATION_BOUNDARY = Object.freeze({
  version: PARAMETERS_V2_VERSION,
  v1EstimatorsSource: 'src/sim/estimators.js',
  v1EstimatorKeys: V2_INITIAL_PARAMETER_KEYS,
  estimableKeys: Object.freeze([]),
  reservedKeys: V2_RESERVED_PARAMETER_KEYS,
  reservedKeysImplemented: Object.freeze([]),
  reservedKeysEstimable: Object.freeze([]),
  v2EstimatorsImplemented: false,
  reservedDefaultsUsedAsEvidence: false,
  reservedDefaultsUsedByPhysics: false,
  reservedDefaultsUsedByPolicy: false,
  closedReasons: Object.freeze([
    V2_PARAMETER_REASONS.UNKNOWN_PARAMETER,
    V2_PARAMETER_REASONS.UNIT_MISMATCH,
    V2_PARAMETER_REASONS.NOT_IMPLEMENTED,
  ]),
});

/**
 * Closed estimation boundary for V2 catalog keys. Unknown keys and mismatched
 * units are refused before any estimation; R keys always return REFUSED with
 * `NOT_IMPLEMENTED`/`RESERVED` support metadata and never a value, evidence,
 * confidence or uncertainty. M keys only delegate to the unchanged V1
 * estimators (no V2 estimator is introduced).
 */
export function getV2EstimationBoundary(key, options = {}) {
  if (typeof key !== 'string' || !V2_ENTRY_BY_KEY.has(key)) {
    return Object.freeze({
      ok: false,
      allowed: false,
      status: 'REFUSED',
      reason: V2_PARAMETER_REASONS.UNKNOWN_PARAMETER,
      code: V2_PARAMETER_REASONS.UNKNOWN_PARAMETER,
      key: typeof key === 'string' ? key : null,
      unit: null,
      value: null,
      evidence: null,
      confidence: null,
      uncertainty: null,
    });
  }
  const definition = V2_ENTRY_BY_KEY.get(key);
  const opts = options === null || typeof options !== 'object' || Array.isArray(options) ? {} : options;
  const unitProvided = Object.prototype.hasOwnProperty.call(opts, 'unit');
  if (opts.requireUnit === true || unitProvided) {
    if (opts.unit !== definition.unit) {
      return Object.freeze({
        ok: false,
        allowed: false,
        status: 'REFUSED',
        reason: V2_PARAMETER_REASONS.UNIT_MISMATCH,
        code: V2_PARAMETER_REASONS.UNIT_MISMATCH,
        key,
        expectedUnit: definition.unit,
        unit: opts.unit === undefined ? null : opts.unit,
        value: null,
        evidence: null,
        confidence: null,
        uncertainty: null,
      });
    }
  }
  if (definition.stage === PARAMETER_STAGES.RESERVED) {
    return Object.freeze({
      ok: false,
      allowed: false,
      status: 'REFUSED',
      reason: V2_PARAMETER_REASONS.NOT_IMPLEMENTED,
      code: V2_PARAMETER_REASONS.RESERVED,
      reasonCode: V2_PARAMETER_REASONS.NOT_IMPLEMENTED,
      key,
      unit: definition.unit,
      stage: definition.stage,
      supportStatus: PARAMETER_SUPPORT_STATUS.RESERVED,
      reserved: true,
      implemented: false,
      estimable: false,
      learnable: false,
      estimator: null,
      value: null,
      evidence: null,
      confidence: null,
      uncertainty: null,
      published: false,
      mutatesProfile: false,
    });
  }
  return Object.freeze({
    ok: true,
    allowed: true,
    status: 'DELEGATE_V1_ESTIMATOR',
    reason: null,
    code: null,
    key,
    unit: definition.unit,
    stage: definition.stage,
    supportStatus: definition.status,
    reserved: false,
    implemented: definition.implemented,
    estimable: false,
    learnable: false,
    estimator: 'src/sim/estimators.js',
    delegate: 'V1_ESTIMATOR',
    value: null,
    evidence: null,
    confidence: null,
    uncertainty: null,
    published: false,
    mutatesProfile: false,
  });
}
