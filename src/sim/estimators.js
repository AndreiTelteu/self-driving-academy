/**
 * V1 per-key style estimators for the 24 initial learning target (M) keys:
 * speed/pacing, acceleration/braking, following, signals, STOP/yield and lane
 * change families (PBI 295).
 *
 * Invariants: pure CPU ES module with no DOM, renderer, audio, wall clock,
 * timer, network, `Math.random`, hidden source of truth or per-tick JSON.
 * Estimators consume PBI 294 evidence read models (when supplied) for
 * sufficiency thresholds, exposure floors, varied-speed requirements and
 * confidence/contradiction, plus caller-supplied qualified per-key facts for
 * the numeric measurements. They never mutate the evidence ledger, catalog,
 * profile, jobs or versions and always return deeply frozen, unpublished
 * candidate records validated against the PBI 293 catalog. Timing uses the
 * authoritative fixed 120 Hz tick (`ticks / 120`); frame counts and wall-clock
 * proxies are never accepted. Missing or insufficient evidence yields a
 * closed non-candidate status (`UNOBSERVED`, `INSUFFICIENT_EVIDENCE`,
 * `UNIDENTIFIED`) with `value: null`, never an invented zero or 100%.
 *
 * Documented formulas: speed keys use the deterministic median of observed
 * speed (minus posted limit for delta keys) over eligible samples; curve
 * lateral preference is intentional normalized lateral demand times that
 * observation's class lateral ceiling; approach speed is the median of
 * explicitly no-stop approach speeds; desired acceleration / comfort
 * deceleration use nearest-rank p50 after trimming the outer 10% of each tail
 * of normalized fractions multiplied by the declared sedan reference ceiling
 * (provisional until the vehicle-class catalog exists); acceleration jerk is
 * the same trimmed nearest-rank p50 of |tick-to-tick SI jerk|; brake reaction
 * delay uses measured integer `reactionTicks / 120` with an observable
 * stimulus. `following_time_headway` and `following_min_gap` are the slope and
 * intercept of the ordinary-least-squares fit
 * `gapM = following_min_gap + following_time_headway * speedMps` on moving
 * LEADER episodes, published together only with distinct observed speeds and
 * nonnegative coefficients, with residual RMS reported; a single speed is
 * `UNIDENTIFIED`/`WEAK_IDENTIFICATION_SPEED_VARIATION_REQUIRED`.
 * `queue_standstill_gap` uses only ego and leader below 0.1 m/s;
 * `following_speed_gain` requires separately observed speed-gain facts.
 * Red stop probability is eligible certain HELD / eligible certain RED with
 * TRUNCATED reported separately; zero denominator is refused with
 * `ZERO_CERTAIN_RED_DENOMINATOR`. STOP compliance uses only FREE_TRAFFIC
 * usable-prefix certain learning-eligible STOP_LINE facts; LEADER/QUEUE/
 * BLOCKED causes stay in coverage but not compliance, rolling stops are a
 * separate result and never complete stops, coverage shortfalls refuse, and
 * zero compliance denominator is `ZERO_ELIGIBLE_STOP_DENOMINATOR`. YIELD and
 * optional LANE_CHANGE threshold keys return the tightest accepted value as
 * `OBSERVED_LOWER_BOUND` without refusals, or a bounded interval
 * `[max(refused), min(accepted)]` with `value: null` when both exist; inverted
 * intervals are `UNIDENTIFIED`/`INVERTED_ESTIMATOR_INTERVAL`. Lane-change
 * route-required facts are counted and excluded before measurement; cooldown
 * uses measured tick intervals `ticks / 120` only. Signal offset/horizon and
 * green delay aggregate per opportunity, not per frame; the arithmetic mean
 * for signals is an explicit calibration limitation.
 *
 * Values are clamped only to the inclusive catalog range after computation
 * (`clampedToBounds` and `rawValue` are reported); risky-but-valid values are
 * never contracted toward a default. Every candidate carries value/key/unit/
 * evidence/reason/confidence and can be validated atomically against the
 * catalog (`validateEstimatorCandidate`, `validateEstimatorCandidates`,
 * `estimateAll`). `toConfidenceCandidate` projects a candidate to the exact
 * field set accepted by PBI 294's `evaluateEvidenceConfidence` /
 * `ledger.evaluateConfidence`.
 *
 * Exports: version/limits/status/reason/family vocabularies, reference class
 * and estimator registry, per-family and per-key estimators (`estimateKey`,
 * `estimateAll`), catalog candidate validation helpers and the confidence
 * projection helper.
 */

import { TICK_HZ, FIXED_DT } from './events.js';
import {
  ELIGIBILITY_CLASSES,
  ELIGIBILITY_LABELS,
  OPPORTUNITY_KINDS,
  OPPORTUNITY_OUTCOMES,
  OPPORTUNITY_STATES,
  OPPORTUNITY_TRUNCATION_REASONS,
  OUTCOME_BY_KIND,
} from './opportunities.js';
import {
  PARAMETER_CATALOG_VERSION,
  PARAMETER_DEFINITIONS,
  PARAMETER_SCHEMA_VERSION,
  PARAMETER_UNITS,
  V1_PARAMETER_KEYS,
  getParameter,
  validateParameterValue,
} from './parameters.js';
import {
  CONFIDENCE_STATES,
  CONTRADICTION_SEVERITIES,
  EVIDENCE_LIMITS,
  EVIDENCE_REASONS,
  EVIDENCE_STATES,
  QUALITY_LEVELS,
  QUALITY_THRESHOLDS,
  UNCERTAINTY_LEVELS,
  evaluateEvidenceConfidence,
  getSufficiencyThresholds,
} from './evidence.js';
import { COMPLETENESS_DEGREES, ROAD_KINDS } from './telemetry.js';

export const ESTIMATORS_VERSION = '295-estimators-v1';
export const ESTIMATORS_SCHEMA_VERSION = 1;
export const ESTIMATORS_UNITS = PARAMETER_UNITS;
export const ESTIMATORS_TICK_HZ = TICK_HZ;
export const ESTIMATORS_FIXED_DT = FIXED_DT;

export const ESTIMATOR_FAMILIES = Object.freeze({
  SPEED_PACING: 'SPEED_PACING',
  LONGITUDINAL: 'LONGITUDINAL',
  FOLLOWING: 'FOLLOWING',
  SIGNALS: 'SIGNALS',
  STOP_YIELD: 'STOP_YIELD',
  LANE_CHANGE: 'LANE_CHANGE',
});
const FAMILY_VALUES = Object.freeze(Object.values(ESTIMATOR_FAMILIES));

export const ESTIMATOR_STATUS = Object.freeze({
  CANDIDATE: 'CANDIDATE',
  UNIDENTIFIED: 'UNIDENTIFIED',
  INSUFFICIENT_EVIDENCE: 'INSUFFICIENT_EVIDENCE',
  UNOBSERVED: 'UNOBSERVED',
  REFUSED: 'REFUSED',
});
const STATUS_VALUES = Object.freeze(Object.values(ESTIMATOR_STATUS));

export const ESTIMATOR_BOUNDS = Object.freeze({
  OBSERVED_LOWER_BOUND: 'OBSERVED_LOWER_BOUND',
  BOUNDED_INTERVAL: 'BOUNDED_INTERVAL',
});

export const STOP_CAUSES = Object.freeze({
  STOP_LINE: 'STOP_LINE',
  LEADER: 'LEADER',
  QUEUE: 'QUEUE',
  BLOCKED: 'BLOCKED',
});
const STOP_CAUSE_VALUES = Object.values(STOP_CAUSES);

export const ESTIMATOR_LIMITS = Object.freeze({
  maxFacts: 4096,
  maxCandidateReasons: EVIDENCE_LIMITS.maxCandidateReasons,
  maxCandidateBounds: EVIDENCE_LIMITS.maxCandidateBounds,
  maxSourceSegments: EVIDENCE_LIMITS.maxSourceSegments,
  maxContexts: EVIDENCE_LIMITS.maxContexts,
  maxIdentityCodeUnits: EVIDENCE_LIMITS.opportunityIdCodeUnits,
  maxLabelCodeUnits: EVIDENCE_LIMITS.labelCodeUnits,
  trimmedTailFraction: 0.1,
  standstillSpeedThresholdMps: 0.1,
});

/**
 * Provisional sedan reference class used to project class-normalized
 * acceleration/deceleration fractions to SI in the absence of the planned V2
 * vehicle-class catalog. These are starting calibration fixtures (matching the
 * telemetry normalization test class and the documented 8 m/s2 sedan service
 * brake in AUTOPILOT.md), not published profile values. Callers may supply an
 * explicit validated `referenceClass` input instead.
 */
export const SEDAN_REFERENCE_CLASS = Object.freeze({
  classId: 'sedan',
  classMaxAcceleration: 4,
  classMaxBraking: 8,
  classMaxLateralAcceleration: 10,
});

/** Closed reason codes for estimator refusal, exclusions and validation. */
export const ESTIMATOR_REASONS = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_KEY: 'INVALID_KEY',
  KEY_UNKNOWN: 'KEY_UNKNOWN',
  KEY_EXTENSION_STAGE: 'KEY_EXTENSION_STAGE',
  KEY_MISMATCH: 'KEY_MISMATCH',
  KEY_FAMILY_MISMATCH: 'KEY_FAMILY_MISMATCH',
  INVALID_FACTS: 'INVALID_FACTS',
  INVALID_FACT: 'INVALID_FACT',
  FACT_LIMIT: 'FACT_LIMIT',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_VALUE: 'INVALID_VALUE',
  VALUE_NOT_FINITE: 'VALUE_NOT_FINITE',
  VALUE_OUT_OF_RANGE: 'VALUE_OUT_OF_RANGE',
  UNIT_MISMATCH: 'UNIT_MISMATCH',
  INVALID_IDENTITY: 'INVALID_IDENTITY',
  INVALID_OCCURRENCE: 'INVALID_OCCURRENCE',
  INVALID_TICKS: 'INVALID_TICKS',
  INVALID_KIND: 'INVALID_KIND',
  INVALID_OUTCOME: 'INVALID_OUTCOME',
  INVALID_INTERVAL: 'INVALID_INTERVAL',
  INVALID_STATUS: 'INVALID_STATUS',
  INVALID_REASON: 'INVALID_REASON',
  INVALID_EVIDENCE: 'INVALID_EVIDENCE',
  INVALID_DENOMINATORS: 'INVALID_DENOMINATORS',
  INVALID_REFERENCE_CLASS: 'INVALID_REFERENCE_CLASS',
  INVALID_EVIDENCE_DETAIL: 'INVALID_EVIDENCE_DETAIL',
  CANDIDATE_INVALID: 'CANDIDATE_INVALID',
  CANDIDATE_LIMIT: 'CANDIDATE_LIMIT',
  CANDIDATE_VALIDATION_FAILED: 'CANDIDATE_VALIDATION_FAILED',
  ENTRIES_EMPTY: 'ENTRIES_EMPTY',
  DUPLICATE_KEY: 'DUPLICATE_KEY',

  NO_QUALIFYING_EVIDENCE: 'NO_QUALIFYING_EVIDENCE',
  MISSING_ESTIMATOR_FACTS: 'MISSING_ESTIMATOR_FACTS',
  SINGLE_OBSERVATION: 'SINGLE_OBSERVATION',
  INSUFFICIENT_EVIDENCE: 'INSUFFICIENT_EVIDENCE',
  INSUFFICIENT_EFFECTIVE_EPISODES: 'INSUFFICIENT_EFFECTIVE_EPISODES',
  INSUFFICIENT_DISTINCT_EPISODES_OR_VARIATION: 'INSUFFICIENT_DISTINCT_EPISODES_OR_VARIATION',
  SHORT_INTERVAL_BELOW_MINIMUM_EXPOSURE: 'SHORT_INTERVAL_BELOW_MINIMUM_EXPOSURE',
  CORRELATED_EPISODES_REDUCED_EFFECTIVE_COUNT: 'CORRELATED_EPISODES_REDUCED_EFFECTIVE_COUNT',
  BELOW_MIN_EXPOSURE: 'BELOW_MIN_EXPOSURE',
  VARIED_SPEEDS_REQUIRED: 'VARIED_SPEEDS_REQUIRED',
  MISSING_EPISODE_EXPOSURE: 'MISSING_EPISODE_EXPOSURE',
  EPISODE_DETAIL_MISMATCH: 'EPISODE_DETAIL_MISMATCH',
  WEAK_IDENTIFICATION_SPEED_VARIATION_REQUIRED: 'WEAK_IDENTIFICATION_SPEED_VARIATION_REQUIRED',
  NEGATIVE_FITTED_COEFFICIENT: 'NEGATIVE_FITTED_COEFFICIENT',
  NO_ACCEPTED_GAPS: 'NO_ACCEPTED_GAPS',
  NO_COMPLETED_LANE_CHANGES: 'NO_COMPLETED_LANE_CHANGES',
  INVERTED_ESTIMATOR_INTERVAL: 'INVERTED_ESTIMATOR_INTERVAL',
  ZERO_CERTAIN_RED_DENOMINATOR: 'ZERO_CERTAIN_RED_DENOMINATOR',
  ZERO_ELIGIBLE_STOP_DENOMINATOR: 'ZERO_ELIGIBLE_STOP_DENOMINATOR',
  MISSING_STOP_COVERAGE: 'MISSING_STOP_COVERAGE',
  INCOMPLETE_CERTAIN_COVERAGE: 'INCOMPLETE_CERTAIN_COVERAGE',
  DENOMINATOR_MISMATCH: 'DENOMINATOR_MISMATCH',
  NO_UNBLOCKED_GREEN_DEPARTURES: 'NO_UNBLOCKED_GREEN_DEPARTURES',
  NO_QUALIFYING_FACTS: 'NO_QUALIFYING_FACTS',

  WINDOW_INELIGIBLE: 'WINDOW_INELIGIBLE',
  WINDOW_EXCLUDED: 'WINDOW_EXCLUDED',
  WINDOW_NOT_ELIGIBLE: 'WINDOW_NOT_ELIGIBLE',
  INCOMPLETE_WINDOW: 'INCOMPLETE_WINDOW',
  PREFIX_NOT_ELIGIBLE: 'PREFIX_NOT_ELIGIBLE',
  ARTIFACT_PRESENT: 'ARTIFACT_PRESENT',
  SEGMENT_NOT_LEARNING: 'SEGMENT_NOT_LEARNING',
  SEGMENT_NOT_LEARNING_ELIGIBLE: 'SEGMENT_NOT_LEARNING_ELIGIBLE',
  INCOMPLETE_OPPORTUNITY: 'INCOMPLETE_OPPORTUNITY',
  KIND_MISMATCH: 'KIND_MISMATCH',
  CONTEXT_MISMATCH: 'CONTEXT_MISMATCH',
  ROAD_KIND_MISMATCH: 'ROAD_KIND_MISMATCH',
  LEADER_BOUND_EXCLUDED: 'LEADER_BOUND_EXCLUDED',
  STOP_REQUIRED_EXCLUDED: 'STOP_REQUIRED_EXCLUDED',
  STOP_NOT_REQUIRED_UNKNOWN: 'STOP_NOT_REQUIRED_UNKNOWN',
  CAPABILITY_LIMITED: 'CAPABILITY_LIMITED',
  NON_INTENTIONAL_FEATURE: 'NON_INTENTIONAL_FEATURE',
  CURVE_RADIUS_REQUIRED: 'CURVE_RADIUS_REQUIRED',
  MECHANICAL_SATURATION_EXCLUDED: 'MECHANICAL_SATURATION_EXCLUDED',
  STIMULUS_NOT_OBSERVABLE: 'STIMULUS_NOT_OBSERVABLE',
  REACTION_NOT_PREFERENCE_USABLE: 'REACTION_NOT_PREFERENCE_USABLE',
  REACTION_NOT_ACCEPTED: 'REACTION_NOT_ACCEPTED',
  MISSING_REACTION_TICKS: 'MISSING_REACTION_TICKS',
  MISSING_POSTED_LIMIT: 'MISSING_POSTED_LIMIT',
  MISSING_SPEED_SAMPLE: 'MISSING_SPEED_SAMPLE',
  MISSING_ROAD_KIND: 'MISSING_ROAD_KIND',
  MISSING_ACCELERATION_FRACTION: 'MISSING_ACCELERATION_FRACTION',
  MISSING_DECELERATION_FRACTION: 'MISSING_DECELERATION_FRACTION',
  MISSING_JERK_SAMPLE: 'MISSING_JERK_SAMPLE',
  MISSING_LATERAL_FEATURE: 'MISSING_LATERAL_FEATURE',
  MISSING_CLASS_CAPABILITY: 'MISSING_CLASS_CAPABILITY',
  MISSING_GAP: 'MISSING_GAP',
  MISSING_SPEED_FOR_HEADWAY: 'MISSING_SPEED_FOR_HEADWAY',
  NOT_MOVING_EXCLUDED: 'NOT_MOVING_EXCLUDED',
  MISSING_STANDSTILL_SPEEDS: 'MISSING_STANDSTILL_SPEEDS',
  NOT_STANDSTILL_EXCLUDED: 'NOT_STANDSTILL_EXCLUDED',
  MISSING_SEPARATE_SPEED_GAIN_FACT: 'MISSING_SEPARATE_SPEED_GAIN_FACT',
  MISSING_STOP_LINE_OFFSET: 'MISSING_STOP_LINE_OFFSET',
  MISSING_BRAKE_HORIZON: 'MISSING_BRAKE_HORIZON',
  MISSING_DEPARTURE_TICKS: 'MISSING_DEPARTURE_TICKS',
  MISSING_DWELL_TICKS: 'MISSING_DWELL_TICKS',
  MISSING_PRIORITY_GAP: 'MISSING_PRIORITY_GAP',
  MISSING_STOP_CAUSE: 'MISSING_STOP_CAUSE',
  NON_STOP_LINE_CAUSE: 'NON_STOP_LINE_CAUSE',
  NOT_COMPLETE_STOP: 'NOT_COMPLETE_STOP',
  NOT_STOPPED_AT_RED: 'NOT_STOPPED_AT_RED',
  GREEN_NOT_RELEASED: 'GREEN_NOT_RELEASED',
  BLOCKED_GREEN_EXCLUDED: 'BLOCKED_GREEN_EXCLUDED',
  NOT_COMPLETED: 'NOT_COMPLETED',
  NO_OPTIONAL_LANE_CHANGES: 'NO_OPTIONAL_LANE_CHANGES',
  MISSING_FRONT_GAP: 'MISSING_FRONT_GAP',
  MISSING_BACK_GAP: 'MISSING_BACK_GAP',
  MISSING_SPEED_GAIN: 'MISSING_SPEED_GAIN',
  MISSING_TICK_GAP: 'MISSING_TICK_GAP',

  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
});
const ESTIMATOR_REASON_SET = new Set(Object.keys(ESTIMATOR_REASONS));

const EVIDENCE_REASON_SET = new Set(Object.values(EVIDENCE_REASONS));
const CLOSED_REASON_SET = new Set([
  ...Object.keys(ESTIMATOR_REASONS),
  ...Object.values(EVIDENCE_REASONS),
]);

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ROAD_KIND_VALUES = Object.freeze(Object.values(ROAD_KINDS));
const COMPLETENESS_VALUES = Object.freeze(Object.values(COMPLETENESS_DEGREES));
const OPPORTUNITY_KIND_VALUES = Object.freeze(Object.values(OPPORTUNITY_KINDS));
const OPPORTUNITY_STATE_VALUES = Object.freeze(Object.values(OPPORTUNITY_STATES));
const OPPORTUNITY_OUTCOME_VALUES = Object.freeze(Object.values(OPPORTUNITY_OUTCOMES));
const ELIGIBILITY_LABEL_VALUES = Object.freeze(Object.keys(ELIGIBILITY_LABELS));
const ELIGIBILITY_CLASS_VALUES = Object.freeze(Object.values(ELIGIBILITY_CLASSES));
const OPPORTUNITY_TRUNCATION_VALUES = Object.freeze(Object.values(OPPORTUNITY_TRUNCATION_REASONS));
const SEGMENT_MODE_VALUES = Object.freeze(['AUTO', 'MANUAL', 'LEARNING']);
const KIND_OUTCOMES = Object.freeze(Object.fromEntries(
  OPPORTUNITY_KIND_VALUES.map((kind) => [kind, new Set(OUTCOME_BY_KIND[kind].outcomes)]),
));

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedId(value, maxLength = ESTIMATOR_LIMITS.maxIdentityCodeUnits) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function inspectPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, kind: 'NON_PLAIN_OBJECT' };
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return { ok: false, kind: 'NON_PLAIN_OBJECT' };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, kind: 'NON_PLAIN_OBJECT' };
  }
  let symbols;
  let names;
  try {
    symbols = Object.getOwnPropertySymbols(value);
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, kind: 'NON_PLAIN_OBJECT' };
  }
  if (symbols.length > 0) return { ok: false, kind: 'NON_PLAIN_OBJECT' };
  const fields = new Map();
  for (const name of names) {
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, kind: 'NON_PLAIN_OBJECT', field: name };
    }
    if (!desc) continue;
    if (desc.get || desc.set) {
      return { ok: false, kind: 'NON_PLAIN_OBJECT', field: name };
    }
    if (!desc.enumerable) {
      return { ok: false, kind: 'NON_PLAIN_OBJECT', field: name };
    }
    fields.set(name, desc.value);
  }
  return { ok: true, names, fields };
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function roundTo(value, digits = 3) {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function normalizeZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function pushUnique(list, value) {
  if (typeof value !== 'string' || value.length === 0) return;
  if (!list.includes(value)) list.push(value);
}

function canonicalReason(token, fallback = ESTIMATOR_REASONS.INSUFFICIENT_EVIDENCE) {
  if (typeof token !== 'string') return fallback;
  if (ESTIMATOR_REASON_SET.has(token)) return token;
  if (EVIDENCE_REASON_SET.has(token)) {
    // Evidence reasons used by the estimator are listed explicitly; map any
    // remaining closed evidence code to the generic insufficient reason.
    return fallback;
  }
  return fallback;
}

function makeMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function trimmedNearestRankP50(values, tailFraction = ESTIMATOR_LIMITS.trimmedTailFraction) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const trim = Math.floor(sorted.length * tailFraction);
  const start = trim;
  const end = sorted.length - trim;
  const trimmed = end > start ? sorted.slice(start, end) : sorted;
  const rank = Math.max(1, Math.ceil(0.5 * trimmed.length));
  return {
    value: trimmed[Math.min(trimmed.length, rank) - 1],
    trimmedCount: sorted.length - trimmed.length,
    sampleCount: sorted.length,
  };
}

function speedBandFor(speedMps) {
  // Matches PBI 294 SPEED_BAND_EDGES (LOW <5, MID <15, HIGH >=15 m/s).
  if (speedMps < 5) return 'LOW';
  if (speedMps < 15) return 'MID';
  return 'HIGH';
}

function incrementReason(map, reason) {
  if (!map[reason]) map[reason] = 0;
  map[reason] += 1;
}

function sumReasonMap(map) {
  let total = 0;
  for (const key of Object.keys(map)) total += map[key];
  return total;
}

function copyPositiveReasonMap(map) {
  const out = {};
  const keys = Object.keys(map).filter((key) => map[key] > 0).sort(compareCodeUnits);
  for (const key of keys) out[key] = map[key];
  return out;
}

/* -------------------------------------------------------------------------- */
/* Estimator registry                                                         */
/* -------------------------------------------------------------------------- */

const ESTIMATOR_META = Object.freeze({
  speed_delta_urban: Object.freeze({
    family: ESTIMATOR_FAMILIES.SPEED_PACING,
    estimator: 'speed_delta_median_v1',
  }),
  speed_delta_residential: Object.freeze({
    family: ESTIMATOR_FAMILIES.SPEED_PACING,
    estimator: 'speed_delta_median_v1',
  }),
  curve_lateral_accel: Object.freeze({
    family: ESTIMATOR_FAMILIES.SPEED_PACING,
    estimator: 'curve_lateral_normalized_median_v1',
  }),
  intersection_approach_speed: Object.freeze({
    family: ESTIMATOR_FAMILIES.SPEED_PACING,
    estimator: 'intersection_approach_speed_median_v1',
  }),
  desired_acceleration: Object.freeze({
    family: ESTIMATOR_FAMILIES.LONGITUDINAL,
    estimator: 'desired_acceleration_trimmed_p50_v1',
  }),
  comfort_deceleration: Object.freeze({
    family: ESTIMATOR_FAMILIES.LONGITUDINAL,
    estimator: 'comfort_deceleration_trimmed_p50_v1',
  }),
  acceleration_jerk: Object.freeze({
    family: ESTIMATOR_FAMILIES.LONGITUDINAL,
    estimator: 'acceleration_jerk_trimmed_p50_v1',
  }),
  brake_reaction_delay: Object.freeze({
    family: ESTIMATOR_FAMILIES.LONGITUDINAL,
    estimator: 'brake_reaction_delay_median_v1',
  }),
  following_time_headway: Object.freeze({
    family: ESTIMATOR_FAMILIES.FOLLOWING,
    estimator: 'following_headway_ols_v1',
  }),
  following_min_gap: Object.freeze({
    family: ESTIMATOR_FAMILIES.FOLLOWING,
    estimator: 'following_headway_ols_v1',
  }),
  queue_standstill_gap: Object.freeze({
    family: ESTIMATOR_FAMILIES.FOLLOWING,
    estimator: 'queue_standstill_gap_median_v1',
  }),
  following_speed_gain: Object.freeze({
    family: ESTIMATOR_FAMILIES.FOLLOWING,
    estimator: 'following_speed_gain_median_v1',
  }),
  red_stop_probability: Object.freeze({
    family: ESTIMATOR_FAMILIES.SIGNALS,
    estimator: 'red_stop_probability_ratio_v1',
  }),
  green_start_delay: Object.freeze({
    family: ESTIMATOR_FAMILIES.SIGNALS,
    estimator: 'green_start_delay_mean_v1',
  }),
  red_stop_line_offset: Object.freeze({
    family: ESTIMATOR_FAMILIES.SIGNALS,
    estimator: 'red_stop_line_offset_mean_v1',
  }),
  late_red_brake_threshold: Object.freeze({
    family: ESTIMATOR_FAMILIES.SIGNALS,
    estimator: 'late_red_brake_threshold_mean_v1',
  }),
  stop_full_probability: Object.freeze({
    family: ESTIMATOR_FAMILIES.STOP_YIELD,
    estimator: 'stop_full_probability_ratio_v1',
  }),
  stop_dwell_time: Object.freeze({
    family: ESTIMATOR_FAMILIES.STOP_YIELD,
    estimator: 'stop_dwell_time_median_v1',
  }),
  stop_line_offset: Object.freeze({
    family: ESTIMATOR_FAMILIES.STOP_YIELD,
    estimator: 'stop_line_offset_median_v1',
  }),
  yield_time_gap: Object.freeze({
    family: ESTIMATOR_FAMILIES.STOP_YIELD,
    estimator: 'yield_time_gap_bound_v1',
  }),
  lane_change_front_gap: Object.freeze({
    family: ESTIMATOR_FAMILIES.LANE_CHANGE,
    estimator: 'lane_change_gap_bound_v1',
  }),
  lane_change_back_gap: Object.freeze({
    family: ESTIMATOR_FAMILIES.LANE_CHANGE,
    estimator: 'lane_change_gap_bound_v1',
  }),
  lane_change_speed_gain: Object.freeze({
    family: ESTIMATOR_FAMILIES.LANE_CHANGE,
    estimator: 'lane_change_gap_bound_v1',
  }),
  lane_change_cooldown: Object.freeze({
    family: ESTIMATOR_FAMILIES.LANE_CHANGE,
    estimator: 'lane_change_cooldown_median_v1',
  }),
});

const ESTIMATOR_LIST = Object.freeze(
  PARAMETER_DEFINITIONS.map((definition) => deepFreeze({
    key: definition.key,
    family: ESTIMATOR_META[definition.key].family,
    estimator: ESTIMATOR_META[definition.key].estimator,
    unit: definition.unit,
    context: definition.evidence.context,
    min: definition.min,
    max: definition.max,
    catalogVersion: PARAMETER_CATALOG_VERSION,
    schemaVersion: PARAMETER_SCHEMA_VERSION,
  })),
);

/** Frozen registry map: key -> estimator descriptor for all 24 V1 M keys. */
export const ESTIMATORS = Object.freeze(
  Object.fromEntries(ESTIMATOR_LIST.map((entry) => [entry.key, entry])),
);

export function listEstimators() {
  return ESTIMATOR_LIST;
}

export function getEstimator(key) {
  if (typeof key !== 'string') return null;
  return ESTIMATORS[key] ?? null;
}

/* -------------------------------------------------------------------------- */
/* Input and fact parsing                                                     */
/* -------------------------------------------------------------------------- */

const COMMON_FACT_FIELDS = Object.freeze([
  'opportunityId', 'occurrence', 'segmentId', 'observedTicks',
  'eligible', 'windowComplete', 'prefixUsable', 'completeness', 'label', 'class',
  'artifact', 'artifactKind', 'segmentMode', 'learningEligible', 'state', 'outcome',
  'kind', 'context', 'leaderId', 'speedMps',
]);

const FAMILY_FACT_FIELDS = Object.freeze({
  SPEED_PACING: Object.freeze([
    ...COMMON_FACT_FIELDS,
    'roadKind', 'postedLimitMps', 'leaderBound', 'blocked',
    'lateralFraction', 'classMaxLateralAcceleration', 'curveRadiusM',
    'intentional', 'capabilityLimited', 'preferenceUsable', 'evidenceUse',
    'stopRequired',
  ]),
  LONGITUDINAL: Object.freeze([
    ...COMMON_FACT_FIELDS,
    'accelerationFraction', 'decelerationFraction',
    'classMaxAcceleration', 'classMaxBraking',
    'rawAccelerationMps2', 'rawDecelerationMps2',
    'intentional', 'preferenceUsable', 'capabilityLimited', 'evidenceUse',
    'jerkMps3', 'accelerationMps2', 'previousAccelerationMps2', 'deltaTicks',
    'saturated', 'mechanicalSaturation',
    'reactionTicks', 'observable', 'observability',
  ]),
  FOLLOWING: Object.freeze([
    ...COMMON_FACT_FIELDS,
    'gapM', 'egoSpeedMps', 'leaderSpeedMps', 'speedGainPerSecond',
  ]),
  SIGNALS: Object.freeze([
    ...COMMON_FACT_FIELDS,
    'stopLineOffsetM', 'brakeHorizonSeconds', 'onsetTick', 'responseTick',
    'blocked', 'blockedByLeader',
  ]),
  STOP_YIELD: Object.freeze([
    ...COMMON_FACT_FIELDS,
    'stopCause', 'rollingStop', 'dwellTicks', 'stopLineOffsetM', 'priorityGapSeconds',
  ]),
  LANE_CHANGE: Object.freeze([
    ...COMMON_FACT_FIELDS,
    'routeRequired', 'frontGapM', 'backGapM', 'speedGainMps', 'cooldownTicks',
  ]),
});

const FAMILY_FIELD_SETS = Object.freeze({
  SPEED_PACING: new Set(FAMILY_FACT_FIELDS.SPEED_PACING),
  LONGITUDINAL: new Set(FAMILY_FACT_FIELDS.LONGITUDINAL),
  FOLLOWING: new Set(FAMILY_FACT_FIELDS.FOLLOWING),
  SIGNALS: new Set(FAMILY_FACT_FIELDS.SIGNALS),
  STOP_YIELD: new Set(FAMILY_FACT_FIELDS.STOP_YIELD),
  LANE_CHANGE: new Set(FAMILY_FACT_FIELDS.LANE_CHANGE),
});

const BOOLEAN_FACT_FIELDS = Object.freeze([
  'eligible', 'windowComplete', 'prefixUsable', 'artifact', 'leaderBound', 'blocked',
  'intentional', 'capabilityLimited', 'preferenceUsable', 'stopRequired',
  'saturated', 'mechanicalSaturation', 'observable', 'blockedByLeader',
  'rollingStop', 'routeRequired', 'learningEligible',
]);

const TICK_FACT_FIELDS = Object.freeze([
  'onsetTick', 'responseTick', 'reactionTicks', 'dwellTicks', 'cooldownTicks',
]);

const NUMBER_FACT_RULES = Object.freeze({
  observedTicks: Object.freeze({ min: 0 }),
  speedMps: Object.freeze({ min: 0 }),
  postedLimitMps: Object.freeze({ exclusiveMin: 0 }),
  egoSpeedMps: Object.freeze({ min: 0 }),
  leaderSpeedMps: Object.freeze({ min: 0 }),
  gapM: Object.freeze({ min: 0 }),
  speedGainPerSecond: Object.freeze({}),
  speedGainMps: Object.freeze({}),
  priorityGapSeconds: Object.freeze({}),
  stopLineOffsetM: Object.freeze({}),
  brakeHorizonSeconds: Object.freeze({ min: 0 }),
  accelerationFraction: Object.freeze({ min: 0 }),
  decelerationFraction: Object.freeze({ min: 0 }),
  lateralFraction: Object.freeze({ min: 0 }),
  classMaxAcceleration: Object.freeze({ exclusiveMin: 0 }),
  classMaxBraking: Object.freeze({ exclusiveMin: 0 }),
  classMaxLateralAcceleration: Object.freeze({ exclusiveMin: 0 }),
  curveRadiusM: Object.freeze({}),
  rawAccelerationMps2: Object.freeze({ min: 0 }),
  rawDecelerationMps2: Object.freeze({ min: 0 }),
  jerkMps3: Object.freeze({}),
  accelerationMps2: Object.freeze({}),
  previousAccelerationMps2: Object.freeze({}),
  frontGapM: Object.freeze({ min: 0 }),
  backGapM: Object.freeze({ min: 0 }),
});

const INPUT_FIELDS = Object.freeze(['key', 'evidence', 'facts', 'denominators', 'referenceClass']);

function makeError(reason, extra) {
  return Object.freeze({
    ok: false,
    reason,
    field: extra?.field ?? null,
    index: extra?.index ?? null,
  });
}

function validateOptionalFieldShape(fact, field, index) {
  const value = fact[field];
  if (value === undefined) return null;
  if (BOOLEAN_FACT_FIELDS.includes(field)) {
    if (typeof value !== 'boolean') return makeError(ESTIMATOR_REASONS.INVALID_FIELD, { field, index });
    return null;
  }
  if (TICK_FACT_FIELDS.includes(field)) {
    if (!isNonNegativeSafeInteger(value)) return makeError(ESTIMATOR_REASONS.INVALID_TICKS, { field, index });
    return null;
  }
  if (NUMBER_FACT_RULES[field] !== undefined) {
    if (!isFiniteNumber(value)) return makeError(ESTIMATOR_REASONS.VALUE_NOT_FINITE, { field, index });
    const rule = NUMBER_FACT_RULES[field];
    if (rule.min !== undefined && value < rule.min) {
      return makeError(ESTIMATOR_REASONS.INVALID_VALUE, { field, index });
    }
    if (rule.exclusiveMin !== undefined && value <= rule.exclusiveMin) {
      return makeError(ESTIMATOR_REASONS.INVALID_VALUE, { field, index });
    }
    return null;
  }
  if (field === 'occurrence') {
    if (!isNonNegativeSafeInteger(value)) {
      return makeError(ESTIMATOR_REASONS.INVALID_OCCURRENCE, { field, index });
    }
    return null;
  }
  if (field === 'deltaTicks') {
    if (!isNonNegativeSafeInteger(value) || value < 1) {
      return makeError(ESTIMATOR_REASONS.INVALID_TICKS, { field, index });
    }
    return null;
  }
  return null;
}

function validateCommonFactShape(fact, index) {
  if (fact.opportunityId !== undefined) {
    if (!isBoundedId(fact.opportunityId)) {
      return makeError(ESTIMATOR_REASONS.INVALID_IDENTITY, { field: 'opportunityId', index });
    }
    if (fact.occurrence === undefined) {
      return makeError(ESTIMATOR_REASONS.MISSING_FIELD, { field: 'occurrence', index });
    }
  }
  if (fact.occurrence !== undefined && fact.opportunityId === undefined) {
    return makeError(ESTIMATOR_REASONS.MISSING_FIELD, { field: 'opportunityId', index });
  }
  if (fact.segmentId !== undefined && !isBoundedId(fact.segmentId)) {
    return makeError(ESTIMATOR_REASONS.INVALID_IDENTITY, { field: 'segmentId', index });
  }
  if (fact.leaderId !== undefined && !isBoundedId(fact.leaderId, ESTIMATOR_LIMITS.maxLabelCodeUnits)) {
    return makeError(ESTIMATOR_REASONS.INVALID_IDENTITY, { field: 'leaderId', index });
  }
  if (fact.label !== undefined) {
    if (typeof fact.label !== 'string' || !ELIGIBILITY_LABEL_VALUES.includes(fact.label)) {
      return makeError(ESTIMATOR_REASONS.INVALID_FIELD, { field: 'label', index });
    }
  }
  if (fact.class !== undefined) {
    if (typeof fact.class !== 'string' || !ELIGIBILITY_CLASS_VALUES.includes(fact.class)) {
      return makeError(ESTIMATOR_REASONS.INVALID_FIELD, { field: 'class', index });
    }
    if (fact.label !== undefined && ELIGIBILITY_LABELS[fact.label].class !== fact.class) {
      return makeError(ESTIMATOR_REASONS.INVALID_FIELD, { field: 'class', index });
    }
  }
  if (fact.completeness !== undefined) {
    if (typeof fact.completeness !== 'string' || !COMPLETENESS_VALUES.includes(fact.completeness)) {
      return makeError(ESTIMATOR_REASONS.INVALID_FIELD, { field: 'completeness', index });
    }
  }
  if (fact.segmentMode !== undefined) {
    if (typeof fact.segmentMode !== 'string' || !SEGMENT_MODE_VALUES.includes(fact.segmentMode)) {
      return makeError(ESTIMATOR_REASONS.INVALID_FIELD, { field: 'segmentMode', index });
    }
  }
  if (fact.state !== undefined) {
    if (typeof fact.state !== 'string' || !OPPORTUNITY_STATE_VALUES.includes(fact.state)) {
      return makeError(ESTIMATOR_REASONS.INVALID_FIELD, { field: 'state', index });
    }
  }
  if (fact.outcome !== undefined && fact.outcome !== null && typeof fact.outcome !== 'string') {
    return makeError(ESTIMATOR_REASONS.INVALID_FIELD, { field: 'outcome', index });
  }
  if (fact.kind !== undefined) {
    if (typeof fact.kind !== 'string' || !OPPORTUNITY_KIND_VALUES.includes(fact.kind)) {
      return makeError(ESTIMATOR_REASONS.INVALID_KIND, { field: 'kind', index });
    }
  }
  if (fact.context !== undefined) {
    if (!isBoundedId(fact.context, ESTIMATOR_LIMITS.maxLabelCodeUnits)) {
      return makeError(ESTIMATOR_REASONS.INVALID_FIELD, { field: 'context', index });
    }
  }
  if (fact.roadKind !== undefined) {
    if (typeof fact.roadKind !== 'string' || !ROAD_KIND_VALUES.includes(fact.roadKind)) {
      return makeError(ESTIMATOR_REASONS.INVALID_FIELD, { field: 'roadKind', index });
    }
  }
  if (fact.stopCause !== undefined) {
    if (typeof fact.stopCause !== 'string' || !STOP_CAUSE_VALUES.includes(fact.stopCause)) {
      return makeError(ESTIMATOR_REASONS.INVALID_FIELD, { field: 'stopCause', index });
    }
  }
  if (fact.evidenceUse !== undefined) {
    if (!isBoundedId(fact.evidenceUse, ESTIMATOR_LIMITS.maxLabelCodeUnits)) {
      return makeError(ESTIMATOR_REASONS.INVALID_FIELD, { field: 'evidenceUse', index });
    }
  }
  if (fact.artifactKind !== undefined) {
    if (!isBoundedId(fact.artifactKind, ESTIMATOR_LIMITS.maxLabelCodeUnits)) {
      return makeError(ESTIMATOR_REASONS.INVALID_FIELD, { field: 'artifactKind', index });
    }
  }
  if (fact.observability !== undefined) {
    const inspected = inspectPlainRecord(fact.observability);
    if (!inspected.ok) {
      return makeError(ESTIMATOR_REASONS.INVALID_FIELD, { field: 'observability', index });
    }
    for (const name of inspected.names) {
      if (name !== 'observable') {
        return makeError(ESTIMATOR_REASONS.UNKNOWN_FIELD, { field: `observability.${name}`, index });
      }
    }
    if (inspected.fields.has('observable') && typeof inspected.fields.get('observable') !== 'boolean') {
      return makeError(ESTIMATOR_REASONS.INVALID_FIELD, { field: 'observability.observable', index });
    }
  }
  const singleFields = [
    ...BOOLEAN_FACT_FIELDS,
    ...TICK_FACT_FIELDS,
    ...Object.keys(NUMBER_FACT_RULES),
    'occurrence',
    'deltaTicks',
  ];
  for (const field of singleFields) {
    if (!Object.prototype.hasOwnProperty.call(fact, field)) continue;
    if (field === 'occurrence') {
      if (!isNonNegativeSafeInteger(fact.occurrence)) {
        return makeError(ESTIMATOR_REASONS.INVALID_OCCURRENCE, { field, index });
      }
      continue;
    }
    const error = validateOptionalFieldShape(fact, field, index);
    if (error !== null) return error;
  }
  return null;
}

function parseFactArray(rawFacts, family) {
  if (rawFacts === undefined) return { ok: true, facts: [] };
  if (!Array.isArray(rawFacts)) {
    return makeError(ESTIMATOR_REASONS.INVALID_FACTS, { field: 'facts' });
  }
  if (rawFacts.length > ESTIMATOR_LIMITS.maxFacts) {
    return makeError(ESTIMATOR_REASONS.FACT_LIMIT, { field: 'facts' });
  }
  const allowed = FAMILY_FIELD_SETS[family];
  const facts = [];
  for (let index = 0; index < rawFacts.length; index += 1) {
    if (!(index in rawFacts)) {
      return makeError(ESTIMATOR_REASONS.INVALID_FACT, { index });
    }
    const raw = rawFacts[index];
    const inspected = inspectPlainRecord(raw);
    if (!inspected.ok) {
      return makeError(ESTIMATOR_REASONS.INVALID_FACT, { index });
    }
    const copy = {};
    for (const name of inspected.names) {
      if (!allowed.has(name)) {
        return makeError(ESTIMATOR_REASONS.UNKNOWN_FIELD, { field: name, index });
      }
      copy[name] = inspected.fields.get(name);
    }
    const commonError = validateCommonFactShape(copy, index);
    if (commonError !== null) return commonError;
    Object.defineProperty(copy, '__index', {
      value: index,
      enumerable: false,
      writable: false,
      configurable: false,
    });
    facts.push(copy);
  }
  return { ok: true, facts };
}

function parseEvidenceReadModel(rawEvidence, key) {
  if (rawEvidence === undefined || rawEvidence === null) return { ok: true, evidenceInfo: null };
  const inspected = inspectPlainRecord(rawEvidence);
  if (!inspected.ok) {
    return makeError(ESTIMATOR_REASONS.INVALID_EVIDENCE, { field: 'evidence' });
  }
  const fields = inspected.fields;
  if (!fields.has('key') || typeof fields.get('key') !== 'string') {
    return makeError(ESTIMATOR_REASONS.INVALID_EVIDENCE, { field: 'evidence.key' });
  }
  if (fields.get('key') !== key) {
    return makeError(ESTIMATOR_REASONS.KEY_MISMATCH, { field: 'evidence.key' });
  }
  const rawState = fields.has('state')
    ? fields.get('state')
    : fields.has('status')
      ? fields.get('status')
      : undefined;
  const stateValues = Object.values(EVIDENCE_STATES);
  if (typeof rawState !== 'string' || !stateValues.includes(rawState)) {
    return makeError(ESTIMATOR_REASONS.INVALID_EVIDENCE, { field: 'evidence.state' });
  }
  const readOptionalReason = (name) => {
    if (!fields.has(name) || fields.get(name) === undefined || fields.get(name) === null) {
      return { ok: true, value: null };
    }
    const value = fields.get(name);
    if (typeof value !== 'string' || !EVIDENCE_REASON_SET.has(value)) {
      return { ok: false, error: makeError(ESTIMATOR_REASONS.INVALID_EVIDENCE, { field: `evidence.${name}` }) };
    }
    return { ok: true, value };
  };
  const reasonCheck = readOptionalReason('reason');
  if (!reasonCheck.ok) return reasonCheck.error;
  const noEstimateCheck = readOptionalReason('noEstimate');
  if (!noEstimateCheck.ok) return noEstimateCheck.error;
  const reasons = [];
  if (fields.has('reasons') && fields.get('reasons') !== undefined && fields.get('reasons') !== null) {
    const rawReasons = fields.get('reasons');
    if (!Array.isArray(rawReasons) || rawReasons.length > ESTIMATOR_LIMITS.maxCandidateReasons) {
      return makeError(ESTIMATOR_REASONS.INVALID_EVIDENCE, { field: 'evidence.reasons' });
    }
    for (let index = 0; index < rawReasons.length; index += 1) {
      if (!(index in rawReasons)) {
        return makeError(ESTIMATOR_REASONS.INVALID_EVIDENCE, { field: 'evidence.reasons', index });
      }
      const token = rawReasons[index];
      if (typeof token !== 'string' || !EVIDENCE_REASON_SET.has(token)) {
        return makeError(ESTIMATOR_REASONS.INVALID_EVIDENCE, { field: 'evidence.reasons', index });
      }
      reasons.push(token);
    }
  }
  const intFields = ['distinctEpisodes', 'representativeCount', 'observationCount', 'shortEpisodeCount', 'variedSpeedBands', 'requiredEffectiveEpisodes'];
  const numFields = ['effectiveEpisodeCount', 'exposureTicks', 'exposureSeconds', 'minimumEpisodeTicks'];
  const extracted = {};
  for (const name of intFields) {
    if (!fields.has(name) || fields.get(name) === undefined || fields.get(name) === null) continue;
    const value = fields.get(name);
    if (!isNonNegativeSafeInteger(value)) {
      return makeError(ESTIMATOR_REASONS.INVALID_EVIDENCE, { field: `evidence.${name}` });
    }
    extracted[name] = value;
  }
  for (const name of numFields) {
    if (!fields.has(name) || fields.get(name) === undefined || fields.get(name) === null) continue;
    const value = fields.get(name);
    if (!isFiniteNumber(value) || value < 0) {
      return makeError(ESTIMATOR_REASONS.INVALID_EVIDENCE, { field: `evidence.${name}` });
    }
    extracted[name] = normalizeZero(value);
  }
  if (extracted.minimumEpisodeTicks !== undefined && extracted.minimumEpisodeTicks <= 0) {
    return makeError(ESTIMATOR_REASONS.INVALID_EVIDENCE, { field: 'evidence.minimumEpisodeTicks' });
  }
  const sourceSegments = [];
  if (fields.has('sourceSegments') && fields.get('sourceSegments') !== undefined && fields.get('sourceSegments') !== null) {
    const rawSegments = fields.get('sourceSegments');
    if (!Array.isArray(rawSegments) || rawSegments.length > ESTIMATOR_LIMITS.maxSourceSegments) {
      return makeError(ESTIMATOR_REASONS.INVALID_EVIDENCE, { field: 'evidence.sourceSegments' });
    }
    for (let index = 0; index < rawSegments.length; index += 1) {
      const segment = rawSegments[index];
      if (!isBoundedId(segment, ESTIMATOR_LIMITS.maxIdentityCodeUnits)) {
        return makeError(ESTIMATOR_REASONS.INVALID_EVIDENCE, { field: 'evidence.sourceSegments', index });
      }
      pushUnique(sourceSegments, segment);
    }
  }
  return {
    ok: true,
    evidenceInfo: Object.freeze({
      state: rawState,
      reason: reasonCheck.value,
      noEstimate: noEstimateCheck.value,
      reasons: Object.freeze(reasons),
      sourceSegments: Object.freeze(sourceSegments),
      ...extracted,
      raw: rawEvidence,
    }),
  };
}

const DENOMINATOR_TOP_FIELDS = new Set([
  'total', 'entered', 'open', 'certain', 'success', 'failure', 'incomplete',
  'learningEligibleCertain', 'byKind', 'byOutcome', 'byTruncationReason',
  'RED', 'GREEN', 'STOP', 'YIELD', 'LANE_CHANGE',
]);
const DENOMINATOR_ENTRY_INT_FIELDS = [
  'total', 'entered', 'open', 'certain', 'success', 'failure', 'incomplete',
  'learningEligibleCertain',
];

function parseDenominatorEntry(rawEntry, label) {
  const inspected = inspectPlainRecord(rawEntry);
  if (!inspected.ok) {
    return makeError(ESTIMATOR_REASONS.INVALID_DENOMINATORS, { field: label });
  }
  const entry = {};
  for (const name of inspected.names) {
    if (DENOMINATOR_ENTRY_INT_FIELDS.includes(name)) {
      const value = inspected.fields.get(name);
      if (!isNonNegativeSafeInteger(value)) {
        return makeError(ESTIMATOR_REASONS.INVALID_DENOMINATORS, { field: `${label}.${name}` });
      }
      entry[name] = value;
      continue;
    }
    if (name === 'outcomes') {
      const nested = inspectPlainRecord(inspected.fields.get(name));
      if (!nested.ok) {
        return makeError(ESTIMATOR_REASONS.INVALID_DENOMINATORS, { field: `${label}.outcomes` });
      }
      const outcomes = {};
      for (const outcomeName of nested.names) {
        if (!OPPORTUNITY_OUTCOME_VALUES.includes(outcomeName)) {
          return makeError(ESTIMATOR_REASONS.INVALID_DENOMINATORS, { field: `${label}.outcomes.${outcomeName}` });
        }
        const value = nested.fields.get(outcomeName);
        if (!isNonNegativeSafeInteger(value)) {
          return makeError(ESTIMATOR_REASONS.INVALID_DENOMINATORS, { field: `${label}.outcomes.${outcomeName}` });
        }
        outcomes[outcomeName] = value;
      }
      entry.outcomes = outcomes;
      continue;
    }
    if (name === 'truncations') {
      const nested = inspectPlainRecord(inspected.fields.get(name));
      if (!nested.ok) {
        return makeError(ESTIMATOR_REASONS.INVALID_DENOMINATORS, { field: `${label}.truncations` });
      }
      const truncations = {};
      for (const truncName of nested.names) {
        if (!OPPORTUNITY_TRUNCATION_VALUES.includes(truncName)) {
          return makeError(ESTIMATOR_REASONS.INVALID_DENOMINATORS, { field: `${label}.truncations.${truncName}` });
        }
        const value = nested.fields.get(truncName);
        if (!isNonNegativeSafeInteger(value)) {
          return makeError(ESTIMATOR_REASONS.INVALID_DENOMINATORS, { field: `${label}.truncations.${truncName}` });
        }
        truncations[truncName] = value;
      }
      entry.truncations = truncations;
      continue;
    }
    return makeError(ESTIMATOR_REASONS.INVALID_DENOMINATORS, { field: `${label}.${name}` });
  }
  return { ok: true, entry };
}

function parseDenominators(raw) {
  if (raw === undefined || raw === null) return { ok: true, denominators: null };
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return makeError(ESTIMATOR_REASONS.INVALID_DENOMINATORS, { field: 'denominators' });
  }
  for (const name of inspected.names) {
    if (!DENOMINATOR_TOP_FIELDS.has(name)) {
      return makeError(ESTIMATOR_REASONS.INVALID_DENOMINATORS, { field: `denominators.${name}` });
    }
  }
  const byKind = {};
  if (inspected.fields.has('byKind') && inspected.fields.get('byKind') !== undefined && inspected.fields.get('byKind') !== null) {
    const nested = inspectPlainRecord(inspected.fields.get('byKind'));
    if (!nested.ok) {
      return makeError(ESTIMATOR_REASONS.INVALID_DENOMINATORS, { field: 'denominators.byKind' });
    }
    for (const kind of nested.names) {
      if (!OPPORTUNITY_KIND_VALUES.includes(kind)) {
        return makeError(ESTIMATOR_REASONS.INVALID_DENOMINATORS, { field: `denominators.byKind.${kind}` });
      }
      const parsed = parseDenominatorEntry(nested.fields.get(kind), `denominators.byKind.${kind}`);
      if (!parsed.ok) return parsed;
      byKind[kind] = parsed.entry;
    }
  }
  for (const kind of OPPORTUNITY_KIND_VALUES) {
    if (inspected.fields.has(kind)) {
      if (byKind[kind] !== undefined) {
        return makeError(ESTIMATOR_REASONS.INVALID_DENOMINATORS, { field: `denominators.${kind}` });
      }
      const parsed = parseDenominatorEntry(inspected.fields.get(kind), `denominators.${kind}`);
      if (!parsed.ok) return parsed;
      byKind[kind] = parsed.entry;
    }
  }
  return { ok: true, denominators: Object.freeze({ byKind: Object.freeze(byKind) }) };
}

function parseReferenceClass(raw) {
  if (raw === undefined || raw === null) return { ok: true, referenceClass: SEDAN_REFERENCE_CLASS };
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return makeError(ESTIMATOR_REASONS.INVALID_REFERENCE_CLASS, { field: 'referenceClass' });
  }
  const allowed = ['classId', 'classMaxAcceleration', 'classMaxBraking', 'classMaxLateralAcceleration'];
  for (const name of inspected.names) {
    if (!allowed.includes(name)) {
      return makeError(ESTIMATOR_REASONS.INVALID_REFERENCE_CLASS, { field: `referenceClass.${name}` });
    }
  }
  const classId = inspected.fields.get('classId');
  if (!isBoundedId(classId, ESTIMATOR_LIMITS.maxLabelCodeUnits)) {
    return makeError(ESTIMATOR_REASONS.INVALID_REFERENCE_CLASS, { field: 'referenceClass.classId' });
  }
  const out = { classId };
  for (const name of ['classMaxAcceleration', 'classMaxBraking', 'classMaxLateralAcceleration']) {
    const value = inspected.fields.get(name);
    if (!isFiniteNumber(value) || value <= 0) {
      return makeError(ESTIMATOR_REASONS.INVALID_REFERENCE_CLASS, { field: `referenceClass.${name}` });
    }
    out[name] = value;
  }
  return { ok: true, referenceClass: Object.freeze(out) };
}

/* -------------------------------------------------------------------------- */
/* Evidence summary and sufficiency gate                                      */
/* -------------------------------------------------------------------------- */

function defaultIdentity(row, index) {
  if (typeof row.opportunityId === 'string') {
    return `${row.opportunityId}\u0000${row.occurrence ?? 0}`;
  }
  return `#${Number.isSafeInteger(row.__index) ? row.__index : index}`;
}

function followingIdentity(row, index) {
  if (typeof row.opportunityId === 'string') {
    return `${row.opportunityId}\u0000${row.occurrence ?? 0}\u0000${row.leaderId ?? ''}`;
  }
  return `#${Number.isSafeInteger(row.__index) ? row.__index : index}`;
}

function observedTicksOf(row) {
  return isFiniteNumber(row.observedTicks) && row.observedTicks >= 0 ? row.observedTicks : 0;
}

function summarizeFacts(threshold, rows, options = {}) {
  const identityOf = typeof options.identityOf === 'function' ? options.identityOf : defaultIdentity;
  const groups = new Map();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const identity = identityOf(row, index);
    const ticks = observedTicksOf(row);
    const existing = groups.get(identity);
    if (!existing) {
      groups.set(identity, { rep: row, ticks });
    } else if (ticks > existing.ticks) {
      existing.rep = row;
      existing.ticks = ticks;
    }
  }
  let effectiveWeightSum = 0;
  let exposureTicks = 0;
  let shortEpisodeCount = 0;
  const bands = new Set();
  for (const group of groups.values()) {
    const weight = Math.min(1, group.ticks / threshold.minimumEpisodeTicks);
    effectiveWeightSum += weight;
    exposureTicks += group.ticks;
    if (group.ticks < threshold.minimumEpisodeTicks) shortEpisodeCount += 1;
    if (isFiniteNumber(group.rep.speedMps) && group.rep.speedMps >= 0) {
      bands.add(speedBandFor(group.rep.speedMps));
    }
  }
  const effectiveEpisodeCount = roundTo(effectiveWeightSum, 3);
  const exposureSeconds = roundTo(exposureTicks / TICK_HZ, 3);
  const effectiveBelow = effectiveEpisodeCount < threshold.minEpisodes;
  const exposureBelow = threshold.minExposureTicks !== null
    && exposureTicks < threshold.minExposureTicks;
  const variedBad = threshold.requiresVariedSpeeds === true && bands.size < 2;
  const singleObservation = rows.length < 2;
  const reasons = [];
  if (rows.length === 0) {
    pushUnique(reasons, ESTIMATOR_REASONS.NO_QUALIFYING_EVIDENCE);
  }
  if (rows.length === 1) {
    pushUnique(reasons, ESTIMATOR_REASONS.SINGLE_OBSERVATION);
  }
  if (effectiveBelow || exposureBelow) {
    if (shortEpisodeCount > 0) {
      pushUnique(reasons, ESTIMATOR_REASONS.SHORT_INTERVAL_BELOW_MINIMUM_EXPOSURE);
    } else {
      pushUnique(reasons, ESTIMATOR_REASONS.INSUFFICIENT_EFFECTIVE_EPISODES);
    }
    if (exposureBelow) pushUnique(reasons, ESTIMATOR_REASONS.BELOW_MIN_EXPOSURE);
  }
  if (variedBad) pushUnique(reasons, ESTIMATOR_REASONS.VARIED_SPEEDS_REQUIRED);
  const sufficient = rows.length >= 2
    && groups.size > 0
    && !effectiveBelow
    && !exposureBelow
    && !variedBad;
  let reason = null;
  if (rows.length === 0) reason = ESTIMATOR_REASONS.NO_QUALIFYING_EVIDENCE;
  else if (rows.length === 1) reason = ESTIMATOR_REASONS.SINGLE_OBSERVATION;
  else if (!sufficient) reason = reasons[0] ?? ESTIMATOR_REASONS.INSUFFICIENT_DISTINCT_EPISODES_OR_VARIATION;
  return {
    distinctEpisodes: groups.size,
    effectiveEpisodeCount,
    exposureTicks,
    exposureSeconds,
    observationCount: rows.length,
    sampleCount: rows.length,
    shortEpisodeCount,
    variedSpeedBands: bands.size,
    minimumEpisodeTicks: threshold.minimumEpisodeTicks,
    requiresVariedSpeeds: threshold.requiresVariedSpeeds === true,
    sufficient,
    reason,
    reasons,
  };
}

function dedupeFacts(rows, identityOf = defaultIdentity) {
  const map = new Map();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const identity = identityOf(row, index);
    const ticks = observedTicksOf(row);
    const existing = map.get(identity);
    if (!existing) {
      map.set(identity, { row, ticks });
    } else if (ticks > existing.ticks) {
      existing.row = row;
      existing.ticks = ticks;
    }
  }
  return [...map.values()].map((entry) => entry.row);
}

function emptyFactSummary(threshold) {
  return {
    distinctEpisodes: 0,
    effectiveEpisodeCount: 0,
    exposureTicks: 0,
    exposureSeconds: 0,
    observationCount: 0,
    sampleCount: 0,
    shortEpisodeCount: 0,
    variedSpeedBands: 0,
    minimumEpisodeTicks: threshold ? threshold.minimumEpisodeTicks : null,
    requiresVariedSpeeds: threshold ? threshold.requiresVariedSpeeds === true : false,
    sufficient: false,
    reason: ESTIMATOR_REASONS.NO_QUALIFYING_EVIDENCE,
    reasons: [ESTIMATOR_REASONS.NO_QUALIFYING_EVIDENCE],
  };
}

function collectSourceSegments(rows, evidenceInfo) {
  const set = new Set();
  if (evidenceInfo && Array.isArray(evidenceInfo.sourceSegments)) {
    for (const segment of evidenceInfo.sourceSegments) {
      if (typeof segment === 'string') set.add(segment);
    }
  }
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (typeof row.segmentId === 'string' && row.segmentId.length > 0) set.add(row.segmentId);
    }
  }
  return Object.freeze([...set].sort(compareCodeUnits).slice(0, ESTIMATOR_LIMITS.maxSourceSegments));
}

function usabilityExclusion(row, options = {}) {
  const allowedLabels = options.allowedLabels ?? ['FREE_TRAFFIC'];
  if (row.eligible === false) return ESTIMATOR_REASONS.WINDOW_INELIGIBLE;
  if (row.windowComplete === false) return ESTIMATOR_REASONS.INCOMPLETE_WINDOW;
  if (row.prefixUsable === false) return ESTIMATOR_REASONS.PREFIX_NOT_ELIGIBLE;
  if (row.completeness !== undefined && row.completeness !== COMPLETENESS_DEGREES.COMPLETE) {
    return ESTIMATOR_REASONS.INCOMPLETE_WINDOW;
  }
  if (row.artifact === true || (typeof row.artifactKind === 'string' && row.artifactKind.length > 0)) {
    return ESTIMATOR_REASONS.ARTIFACT_PRESENT;
  }
  if (row.segmentMode !== undefined && row.segmentMode !== 'LEARNING') {
    return ESTIMATOR_REASONS.SEGMENT_NOT_LEARNING;
  }
  if (row.learningEligible === false) {
    return ESTIMATOR_REASONS.SEGMENT_NOT_LEARNING_ELIGIBLE;
  }
  if (row.label !== undefined) {
    const spec = ELIGIBILITY_LABELS[row.label];
    if (!spec) return ESTIMATOR_REASONS.WINDOW_NOT_ELIGIBLE;
    if (spec.class === ELIGIBILITY_CLASSES.EXCLUDED) return ESTIMATOR_REASONS.WINDOW_EXCLUDED;
    if (!allowedLabels.includes(row.label)) return ESTIMATOR_REASONS.WINDOW_NOT_ELIGIBLE;
    return null;
  }
  if (row.class !== undefined) {
    if (row.class === ELIGIBILITY_CLASSES.EXCLUDED) return ESTIMATOR_REASONS.WINDOW_EXCLUDED;
    if (row.class !== ELIGIBILITY_CLASSES.ELIGIBLE) return ESTIMATOR_REASONS.WINDOW_NOT_ELIGIBLE;
  }
  return null;
}

function mergeEvidenceReasons(evidenceInfo) {
  if (!evidenceInfo) return [];
  const out = [];
  if (evidenceInfo.reason !== null) {
    pushUnique(out, canonicalReason(evidenceInfo.reason, ESTIMATOR_REASONS.INSUFFICIENT_EVIDENCE));
  }
  for (const token of evidenceInfo.reasons) {
    pushUnique(out, canonicalReason(token, ESTIMATOR_REASONS.INSUFFICIENT_EVIDENCE));
  }
  if (out.length === 0) {
    const fallback = evidenceInfo.noEstimate
      ?? (evidenceInfo.state === EVIDENCE_STATES.NO_EVIDENCE
        ? ESTIMATOR_REASONS.NO_QUALIFYING_EVIDENCE
        : ESTIMATOR_REASONS.INSUFFICIENT_EVIDENCE);
    pushUnique(out, canonicalReason(fallback, ESTIMATOR_REASONS.INSUFFICIENT_EVIDENCE));
  }
  return out;
}

function buildEvidenceSummary(ctx, spec) {
  const threshold = ctx.threshold;
  const evidenceInfo = ctx.evidenceInfo;
  const factSummary = ctx.factSummary ?? emptyFactSummary(threshold);
  const useLedger = evidenceInfo !== null;
  const pick = (value, fallback) => (isFiniteNumber(value) ? value : fallback);
  const excludedByReason = copyPositiveReasonMap(spec.excludedByReason ?? ctx.excludedByReason ?? {});
  const excludedCount = sumReasonMap(excludedByReason);
  const contributingCount = spec.contributingCount ?? ctx.contributingCount ?? 0;
  const sourceSegments = spec.sourceSegments ?? ctx.sourceSegments ?? Object.freeze([]);
  const hasContext = contributingCount > 0
    || (ctx.rawFactsCount ?? 0) > 0
    || (useLedger && (evidenceInfo.distinctEpisodes ?? 0) > 0);
  const contexts = hasContext && threshold ? Object.freeze([threshold.context]) : Object.freeze([]);
  const summary = {
    source: useLedger ? 'LEDGER' : 'FACTS',
    key: ctx.key,
    ledgerState: useLedger ? evidenceInfo.state : null,
    sufficient: spec.sufficient === true,
    distinctEpisodes: useLedger
      ? pick(evidenceInfo.distinctEpisodes, factSummary.distinctEpisodes)
      : factSummary.distinctEpisodes,
    effectiveEpisodeCount: useLedger
      ? pick(evidenceInfo.effectiveEpisodeCount, factSummary.effectiveEpisodeCount)
      : factSummary.effectiveEpisodeCount,
    exposureTicks: useLedger
      ? pick(evidenceInfo.exposureTicks, factSummary.exposureTicks)
      : factSummary.exposureTicks,
    exposureSeconds: useLedger
      ? pick(evidenceInfo.exposureSeconds, factSummary.exposureSeconds)
      : factSummary.exposureSeconds,
    observationCount: useLedger
      ? pick(evidenceInfo.observationCount, factSummary.observationCount)
      : factSummary.observationCount,
    sampleCount: contributingCount,
    shortEpisodeCount: useLedger
      ? pick(evidenceInfo.shortEpisodeCount, factSummary.shortEpisodeCount)
      : factSummary.shortEpisodeCount,
    variedSpeedBands: useLedger
      ? pick(evidenceInfo.variedSpeedBands, factSummary.variedSpeedBands)
      : factSummary.variedSpeedBands,
    requiresVariedSpeeds: threshold ? threshold.requiresVariedSpeeds === true : false,
    minimumEpisodeTicks: useLedger
      ? pick(evidenceInfo.minimumEpisodeTicks, factSummary.minimumEpisodeTicks)
      : factSummary.minimumEpisodeTicks,
    requiredEffectiveEpisodes: useLedger
      ? pick(evidenceInfo.requiredEffectiveEpisodes, threshold ? threshold.minEpisodes : null)
      : threshold ? threshold.minEpisodes : null,
    minExposureTicks: threshold ? threshold.minExposureTicks : null,
    minDurationSeconds: threshold ? threshold.minDurationSeconds : null,
    excludedCount,
    excludedByReason,
    contexts,
    sourceSegments,
  };
  if (spec.evidenceExtra && typeof spec.evidenceExtra === 'object') {
    for (const key of Object.keys(spec.evidenceExtra)) {
      if (!(key in summary)) summary[key] = spec.evidenceExtra[key];
    }
  }
  return summary;
}

function resolveSufficiencyGate(ctx, contributingRows, factSummary) {
  const threshold = ctx.threshold;
  const evidenceInfo = ctx.evidenceInfo;
  const rawFactsCount = ctx.rawFactsCount;
  const excludedReason = ctx.excludedPrimaryReason;
  const evidenceReasons = mergeEvidenceReasons(evidenceInfo);

  if (evidenceInfo !== null) {
    if (evidenceInfo.state === EVIDENCE_STATES.NO_EVIDENCE) {
      const reason = evidenceReasons[0] ?? ESTIMATOR_REASONS.NO_QUALIFYING_EVIDENCE;
      return {
        ok: false,
        status: ESTIMATOR_STATUS.UNOBSERVED,
        reason,
        reasons: evidenceReasons,
        sufficient: false,
      };
    }
    if (evidenceInfo.state === EVIDENCE_STATES.EXCLUDED) {
      const reason = evidenceReasons[0] ?? ESTIMATOR_REASONS.NO_QUALIFYING_EVIDENCE;
      return {
        ok: false,
        status: ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE,
        reason,
        reasons: evidenceReasons,
        sufficient: false,
      };
    }
    if (evidenceInfo.state === EVIDENCE_STATES.INSUFFICIENT) {
      const reason = evidenceReasons[0] ?? ESTIMATOR_REASONS.INSUFFICIENT_DISTINCT_EPISODES_OR_VARIATION;
      return {
        ok: false,
        status: ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE,
        reason,
        reasons: evidenceReasons,
        sufficient: false,
      };
    }
    if (rawFactsCount === 0) {
      return {
        ok: false,
        status: ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE,
        reason: ESTIMATOR_REASONS.MISSING_ESTIMATOR_FACTS,
        reasons: [ESTIMATOR_REASONS.MISSING_ESTIMATOR_FACTS],
        sufficient: false,
      };
    }
    if (contributingRows.length === 0) {
      const reason = excludedReason ?? ESTIMATOR_REASONS.NO_QUALIFYING_FACTS;
      return {
        ok: false,
        status: ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE,
        reason,
        reasons: [reason],
        sufficient: false,
      };
    }
    if (contributingRows.length < 2) {
      return {
        ok: false,
        status: ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE,
        reason: ESTIMATOR_REASONS.SINGLE_OBSERVATION,
        reasons: [ESTIMATOR_REASONS.SINGLE_OBSERVATION],
        sufficient: false,
      };
    }
    if (factSummary.distinctEpisodes < threshold.minEpisodes) {
      return {
        ok: false,
        status: ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE,
        reason: ESTIMATOR_REASONS.INSUFFICIENT_EFFECTIVE_EPISODES,
        reasons: [ESTIMATOR_REASONS.INSUFFICIENT_EFFECTIVE_EPISODES],
        sufficient: false,
      };
    }
    return { ok: true, sufficient: true };
  }

  if (rawFactsCount === 0) {
    return {
      ok: false,
      status: ESTIMATOR_STATUS.UNOBSERVED,
      reason: ESTIMATOR_REASONS.NO_QUALIFYING_EVIDENCE,
      reasons: [ESTIMATOR_REASONS.NO_QUALIFYING_EVIDENCE],
      sufficient: false,
    };
  }
  if (contributingRows.length === 0) {
    const reason = excludedReason ?? ESTIMATOR_REASONS.NO_QUALIFYING_FACTS;
    return {
      ok: false,
      status: ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE,
      reason,
      reasons: [reason],
      sufficient: false,
    };
  }
  if (!factSummary.sufficient) {
    const reasons = factSummary.reasons.length > 0
      ? factSummary.reasons
      : [ESTIMATOR_REASONS.INSUFFICIENT_DISTINCT_EPISODES_OR_VARIATION];
    return {
      ok: false,
      status: ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE,
      reason: factSummary.reason ?? reasons[0],
      reasons,
      sufficient: false,
    };
  }
  return { ok: true, sufficient: true };
}

function readSufficiencyInput(family, key, input) {
  if (input !== undefined && input !== null) {
    const inspectedInput = inspectPlainRecord(input);
    if (!inspectedInput.ok) {
      return makeError(ESTIMATOR_REASONS.INVALID_INPUT, { field: 'input' });
    }
    for (const name of inspectedInput.names) {
      if (!INPUT_FIELDS.includes(name)) {
        return makeError(ESTIMATOR_REASONS.UNKNOWN_FIELD, { field: name });
      }
    }
    if (inspectedInput.fields.has('key')
      && inspectedInput.fields.get('key') !== undefined
      && inspectedInput.fields.get('key') !== null) {
      if (typeof inspectedInput.fields.get('key') !== 'string') {
        return makeError(ESTIMATOR_REASONS.INVALID_KEY, { field: 'key' });
      }
      if (inspectedInput.fields.get('key') !== key) {
        return makeError(ESTIMATOR_REASONS.KEY_MISMATCH, { field: 'key' });
      }
    }
  } else if (input === null) {
    return makeError(ESTIMATOR_REASONS.INVALID_INPUT, { field: 'input' });
  }
  const source = input ?? {};
  const factsResult = parseFactArray(source.facts, family);
  if (!factsResult.ok) return factsResult;
  const evidenceResult = parseEvidenceReadModel(source.evidence, key);
  if (!evidenceResult.ok) return evidenceResult;
  const denominatorsResult = parseDenominators(source.denominators);
  if (!denominatorsResult.ok) return denominatorsResult;
  const referenceResult = parseReferenceClass(source.referenceClass);
  if (!referenceResult.ok) return referenceResult;
  return {
    ok: true,
    facts: factsResult.facts,
    evidenceInfo: evidenceResult.evidenceInfo,
    denominators: denominatorsResult.denominators,
    referenceClass: referenceResult.referenceClass,
  };
}

/* -------------------------------------------------------------------------- */
/* Candidate emission, confidence and refusal                                 */
/* -------------------------------------------------------------------------- */

function emptyEvidenceSummary(key, threshold) {
  return Object.freeze({
    source: 'FACTS',
    key,
    ledgerState: null,
    sufficient: false,
    distinctEpisodes: 0,
    effectiveEpisodeCount: 0,
    exposureTicks: 0,
    exposureSeconds: 0,
    observationCount: 0,
    sampleCount: 0,
    shortEpisodeCount: 0,
    variedSpeedBands: 0,
    requiresVariedSpeeds: threshold ? threshold.requiresVariedSpeeds === true : false,
    minimumEpisodeTicks: threshold ? threshold.minimumEpisodeTicks : null,
    requiredEffectiveEpisodes: threshold ? threshold.minEpisodes : null,
    minExposureTicks: threshold ? threshold.minExposureTicks : null,
    minDurationSeconds: threshold ? threshold.minDurationSeconds : null,
    excludedCount: 0,
    excludedByReason: Object.freeze({}),
    contexts: Object.freeze([]),
    sourceSegments: Object.freeze([]),
  });
}

function buildRawCandidate(ctx, spec) {
  const threshold = ctx.threshold;
  const definition = ctx.definition;
  const meta = ctx.meta;
  const evidence = spec.evidence ?? emptyEvidenceSummary(ctx.key, threshold);
  return deepFreeze({
    version: ESTIMATORS_VERSION,
    schemaVersion: ESTIMATORS_SCHEMA_VERSION,
    units: ESTIMATORS_UNITS,
    tickHz: ESTIMATORS_TICK_HZ,
    fixedDt: ESTIMATORS_FIXED_DT,
    key: ctx.key,
    family: meta ? meta.family : null,
    estimator: meta ? meta.estimator : null,
    unit: definition ? definition.unit : null,
    status: spec.status ?? ESTIMATOR_STATUS.REFUSED,
    value: spec.value ?? null,
    interval: spec.interval ?? null,
    accepted: spec.accepted ?? Object.freeze([]),
    refused: spec.refused ?? Object.freeze([]),
    bound: spec.bound ?? null,
    rawValue: spec.rawValue ?? null,
    clampedToBounds: spec.clampedToBounds === true,
    reason: spec.reason ?? null,
    reasons: spec.reasons ?? Object.freeze([]),
    uncertainty: spec.uncertainty ?? UNCERTAINTY_LEVELS.NONE,
    confidence: spec.confidence ?? CONFIDENCE_STATES.UNOBSERVED,
    confidenceState: spec.confidence ?? CONFIDENCE_STATES.UNOBSERVED,
    confidenceLevel: spec.confidenceLevel ?? QUALITY_LEVELS.NONE,
    quality: spec.quality ?? 0,
    contradiction: spec.contradiction ?? Object.freeze({
      detected: false,
      severity: CONTRADICTION_SEVERITIES.NONE,
      interval: null,
      reason: null,
    }),
    evidence,
    diagnostics: spec.diagnostics ?? Object.freeze({}),
    contexts: evidence.contexts,
    published: false,
    mutatesProfile: false,
  });
}

function makeRefusedCandidate(key, definition, meta, threshold, reason, details) {
  const canonical = canonicalReason(reason, ESTIMATOR_REASONS.INVALID_INPUT);
  return buildRawCandidate({
    key,
    definition,
    meta,
    threshold,
  }, {
    status: ESTIMATOR_STATUS.REFUSED,
    reason: canonical,
    reasons: Object.freeze([canonical]),
    uncertainty: UNCERTAINTY_LEVELS.HIGH,
    confidence: CONFIDENCE_STATES.WEAK,
    confidenceLevel: QUALITY_LEVELS.NONE,
    quality: 0,
    diagnostics: details ?? Object.freeze({}),
  });
}

function ownConfidence(threshold, status, value, interval, evidenceSummary) {
  if (status === ESTIMATOR_STATUS.UNOBSERVED) {
    return {
      confidence: CONFIDENCE_STATES.UNOBSERVED,
      confidenceLevel: QUALITY_LEVELS.NONE,
      quality: 0,
      uncertainty: UNCERTAINTY_LEVELS.NONE,
      contradiction: {
        detected: false,
        severity: CONTRADICTION_SEVERITIES.NONE,
        interval: null,
        reason: null,
      },
    };
  }
  if (status !== ESTIMATOR_STATUS.CANDIDATE) {
    return {
      confidence: CONFIDENCE_STATES.WEAK,
      confidenceLevel: QUALITY_LEVELS.NONE,
      quality: 0,
      uncertainty: UNCERTAINTY_LEVELS.HIGH,
      contradiction: {
        detected: false,
        severity: CONTRADICTION_SEVERITIES.NONE,
        interval: null,
        reason: null,
      },
    };
  }
  const required = Math.max(1, threshold.minEpisodes);
  const ratio = Math.min(1, (evidenceSummary.effectiveEpisodeCount || 0) / required);
  const quality = roundTo(ratio, 3);
  const confidenceLevel = quality >= QUALITY_THRESHOLDS.high
    ? QUALITY_LEVELS.HIGH
    : quality >= QUALITY_THRESHOLDS.moderate
      ? QUALITY_LEVELS.MODERATE
      : quality > 0
        ? QUALITY_LEVELS.LOW
        : QUALITY_LEVELS.NONE;
  let confidence = CONFIDENCE_STATES.WEAK;
  if (value === 0) confidence = CONFIDENCE_STATES.ZERO;
  else if (value !== null || (interval !== null && interval[0] <= interval[1])) {
    confidence = CONFIDENCE_STATES.OBSERVED;
  }
  const uncertainty = confidence === CONFIDENCE_STATES.WEAK
    ? UNCERTAINTY_LEVELS.HIGH
    : (evidenceSummary.effectiveEpisodeCount || 0) >= threshold.minEpisodes * 2
      ? UNCERTAINTY_LEVELS.LOW
      : UNCERTAINTY_LEVELS.MODERATE;
  return {
    confidence,
    confidenceLevel,
    quality: confidence === CONFIDENCE_STATES.WEAK ? 0 : quality,
    uncertainty,
    contradiction: {
      detected: false,
      severity: CONTRADICTION_SEVERITIES.NONE,
      interval: null,
      reason: null,
    },
  };
}

function assessCandidateConfidence(ctx, status, value, interval, accepted, refused, evidenceSummary, reasons) {
  const evidenceInfo = ctx.evidenceInfo;
  const threshold = ctx.threshold;
  if (evidenceInfo !== null) {
    const projection = {
      key: ctx.key,
      status,
      value: status === ESTIMATOR_STATUS.CANDIDATE ? value : null,
      interval: interval === null ? null : Object.freeze([interval[0], interval[1]]),
      unit: ctx.definition.unit,
      contexts: evidenceSummary.contexts,
      reasons: Object.freeze(reasons.filter((reason) => EVIDENCE_REASON_SET.has(reason))),
    };
    if (accepted.length > 0) projection.accepted = accepted;
    if (refused.length > 0) projection.refused = refused;
    const assessment = evaluateEvidenceConfidence({
      key: ctx.key,
      evidence: evidenceInfo.raw,
      candidate: projection,
    });
    if (assessment.ok) {
      return {
        confidence: assessment.state,
        confidenceLevel: assessment.confidence,
        quality: assessment.quality,
        uncertainty: assessment.uncertainty,
        contradiction: assessment.contradiction,
      };
    }
  }
  return ownConfidence(threshold, status, value, interval, evidenceSummary);
}

function emitCandidate(ctx, spec) {
  const definition = ctx.definition;
  const threshold = ctx.threshold;
  let clamped = false;
  const clampValue = (raw) => {
    const clampedValue = Math.min(definition.max, Math.max(definition.min, raw));
    if (clampedValue !== raw) clamped = true;
    return normalizeZero(clampedValue);
  };
  let value = null;
  let rawValue = null;
  if (isFiniteNumber(spec.valueRaw)) {
    rawValue = normalizeZero(spec.valueRaw);
    value = spec.status === ESTIMATOR_STATUS.CANDIDATE ? clampValue(rawValue) : null;
  }
  let interval = null;
  let rawInterval = null;
  if (Array.isArray(spec.intervalRaw) && spec.intervalRaw.length === 2) {
    rawInterval = Object.freeze([normalizeZero(spec.intervalRaw[0]), normalizeZero(spec.intervalRaw[1])]);
    interval = Object.freeze([clampValue(rawInterval[0]), clampValue(rawInterval[1])]);
  }
  const rawAccepted = Array.isArray(spec.acceptedRaw) ? spec.acceptedRaw : [];
  const rawRefused = Array.isArray(spec.refusedRaw) ? spec.refusedRaw : [];
  const accepted = Object.freeze(rawAccepted.map((item) => clampValue(item)));
  const refused = Object.freeze(rawRefused.map((item) => clampValue(item)));
  const status = spec.status;
  let reason = spec.reason === undefined || spec.reason === null
    ? null
    : canonicalReason(spec.reason, ESTIMATOR_REASONS.INSUFFICIENT_EVIDENCE);
  let reasons = Array.isArray(spec.reasons)
    ? spec.reasons.map((token) => canonicalReason(token, ESTIMATOR_REASONS.INSUFFICIENT_EVIDENCE))
    : [];
  reasons = [...new Set(reasons)];
  if (status === ESTIMATOR_STATUS.CANDIDATE) {
    reason = null;
    reasons = [];
  } else {
    if (reason === null) reason = reasons[0] ?? ESTIMATOR_REASONS.INSUFFICIENT_EVIDENCE;
    if (!reasons.includes(reason)) reasons.unshift(reason);
  }
  const evidenceSummary = deepFreeze(buildEvidenceSummary({
    ...ctx,
    factSummary: ctx.factSummary,
  }, {
    ...spec,
    excludedByReason: spec.excludedByReason ?? ctx.excludedByReason,
    contributingCount: spec.contributingCount ?? ctx.contributingCount ?? 0,
    sourceSegments: spec.sourceSegments ?? ctx.sourceSegments ?? Object.freeze([]),
    sufficient: status === ESTIMATOR_STATUS.CANDIDATE || status === ESTIMATOR_STATUS.UNIDENTIFIED
      ? (spec.sufficient ?? false)
      : false,
  }));
  const confidence = assessCandidateConfidence(
    ctx,
    status,
    value,
    interval,
    accepted,
    refused,
    evidenceSummary,
    reason === null ? [] : reasons,
  );
  const candidate = buildRawCandidate(ctx, {
    status,
    value,
    interval,
    accepted,
    refused,
    bound: spec.bound ?? null,
    rawValue,
    clampedToBounds: clamped,
    reason,
    reasons: Object.freeze(reasons),
    uncertainty: confidence.uncertainty,
    confidence: confidence.confidence,
    confidenceLevel: confidence.confidenceLevel,
    quality: confidence.quality,
    contradiction: confidence.contradiction,
    evidence: evidenceSummary,
    diagnostics: spec.diagnostics ?? {},
  });
  const validation = validateEstimatorCandidate(candidate);
  if (!validation.ok) {
    return makeRefusedCandidate(
      ctx.key,
      definition,
      ctx.meta,
      threshold,
      ESTIMATOR_REASONS.CANDIDATE_VALIDATION_FAILED,
      { validationReason: validation.reason, field: validation.field ?? null },
    );
  }
  return candidate;
}

function makeContext(key, definition, meta, threshold, parsed) {
  return {
    key,
    definition,
    meta,
    threshold,
    facts: parsed.facts,
    rawFactsCount: parsed.facts.length,
    evidenceInfo: parsed.evidenceInfo,
    denominators: parsed.denominators,
    referenceClass: parsed.referenceClass,
    excludedByReason: {},
    excludedPrimaryReason: null,
    contributingCount: 0,
    factSummary: emptyFactSummary(threshold),
    sourceSegments: Object.freeze([]),
  };
}

function recordExclusion(ctx, reason) {
  incrementReason(ctx.excludedByReason, reason);
  if (ctx.excludedPrimaryReason === null) ctx.excludedPrimaryReason = reason;
}

function finalizeFactContext(ctx, contributingRows, factSummary, sourceRows) {
  ctx.contributingCount = contributingRows.length;
  ctx.factSummary = factSummary;
  ctx.sourceSegments = collectSourceSegments(sourceRows ?? contributingRows, ctx.evidenceInfo);
}

/* -------------------------------------------------------------------------- */
/* Candidate validation against the PBI 293 catalog                           */
/* -------------------------------------------------------------------------- */

function validationFailure(reason, extras) {
  return Object.freeze({
    ok: false,
    reason,
    key: extras?.key ?? null,
    field: extras?.field ?? null,
  });
}

/**
 * Validate one estimator candidate against the V1 M parameter catalog:
 * known M key, closed status, exact canonical unit, finite and in-range value
 * and interval endpoints, candidate value-or-interval presence, bounded
 * finite accepted/refused arrays, evidence presence and closed reasons.
 */
export function validateEstimatorCandidate(candidate) {
  const inspected = inspectPlainRecord(candidate);
  if (!inspected.ok) {
    return validationFailure(ESTIMATOR_REASONS.CANDIDATE_INVALID);
  }
  const fields = inspected.fields;
  for (const name of ['key', 'status', 'unit', 'value', 'evidence', 'reason']) {
    if (!fields.has(name)) {
      return validationFailure(ESTIMATOR_REASONS.MISSING_FIELD, { field: name });
    }
  }
  const key = fields.get('key');
  if (typeof key !== 'string') return validationFailure(ESTIMATOR_REASONS.KEY_UNKNOWN);
  const definition = getParameter(key);
  if (definition === null) return validationFailure(ESTIMATOR_REASONS.KEY_UNKNOWN, { key });
  if (definition.stage !== 'M' || definition.initialLearningTarget !== true) {
    return validationFailure(ESTIMATOR_REASONS.KEY_EXTENSION_STAGE, { key });
  }
  const status = fields.get('status');
  if (typeof status !== 'string' || !STATUS_VALUES.includes(status)) {
    return validationFailure(ESTIMATOR_REASONS.INVALID_STATUS, { key });
  }
  const unit = fields.get('unit');
  if (unit !== definition.unit) {
    return validationFailure(ESTIMATOR_REASONS.UNIT_MISMATCH, { key });
  }
  const evidenceInspected = inspectPlainRecord(fields.get('evidence'));
  if (!evidenceInspected.ok) {
    return validationFailure(ESTIMATOR_REASONS.CANDIDATE_INVALID, { key, field: 'evidence' });
  }
  const evidenceFields = evidenceInspected.fields;
  if (evidenceFields.has('sufficient') && typeof evidenceFields.get('sufficient') !== 'boolean') {
    return validationFailure(ESTIMATOR_REASONS.CANDIDATE_INVALID, { key, field: 'evidence.sufficient' });
  }
  if (evidenceFields.has('key') && evidenceFields.get('key') !== key) {
    return validationFailure(ESTIMATOR_REASONS.KEY_MISMATCH, { key, field: 'evidence.key' });
  }
  if (evidenceFields.has('excludedCount')
    && (!isNonNegativeSafeInteger(evidenceFields.get('excludedCount')))) {
    return validationFailure(ESTIMATOR_REASONS.CANDIDATE_INVALID, { key, field: 'evidence.excludedCount' });
  }
  if (evidenceFields.has('excludedByReason')) {
    const mapInspected = inspectPlainRecord(evidenceFields.get('excludedByReason'));
    if (!mapInspected.ok) {
      return validationFailure(ESTIMATOR_REASONS.CANDIDATE_INVALID, { key, field: 'evidence.excludedByReason' });
    }
    for (const reasonName of mapInspected.names) {
      if (!CLOSED_REASON_SET.has(reasonName)
        || !isNonNegativeSafeInteger(mapInspected.fields.get(reasonName))) {
        return validationFailure(ESTIMATOR_REASONS.CANDIDATE_INVALID, { key, field: 'evidence.excludedByReason' });
      }
    }
  }
  const reason = fields.get('reason');
  if (reason !== null && (typeof reason !== 'string' || !CLOSED_REASON_SET.has(reason))) {
    return validationFailure(ESTIMATOR_REASONS.INVALID_REASON, { key, field: 'reason' });
  }
  if (fields.has('reasons') && fields.get('reasons') !== undefined && fields.get('reasons') !== null) {
    const reasons = fields.get('reasons');
    if (!Array.isArray(reasons) || reasons.length > ESTIMATOR_LIMITS.maxCandidateReasons) {
      return validationFailure(ESTIMATOR_REASONS.INVALID_REASON, { key, field: 'reasons' });
    }
    for (let index = 0; index < reasons.length; index += 1) {
      const token = reasons[index];
      if (typeof token !== 'string' || !CLOSED_REASON_SET.has(token)) {
        return validationFailure(ESTIMATOR_REASONS.INVALID_REASON, { key, field: 'reasons' });
      }
    }
  }
  const value = fields.get('value');
  if (value !== null && value !== undefined) {
    const check = validateParameterValue(key, value, { unit });
    if (!check.ok) {
      return validationFailure(check.reason, { key, field: 'value' });
    }
  }
  if (status !== ESTIMATOR_STATUS.CANDIDATE && value !== null && value !== undefined) {
    return validationFailure(ESTIMATOR_REASONS.CANDIDATE_INVALID, { key, field: 'value' });
  }
  let interval = null;
  if (fields.has('interval') && fields.get('interval') !== undefined && fields.get('interval') !== null) {
    const rawInterval = fields.get('interval');
    if (!Array.isArray(rawInterval) || rawInterval.length !== 2
      || !(0 in rawInterval) || !(1 in rawInterval)) {
      return validationFailure(ESTIMATOR_REASONS.INVALID_INTERVAL, { key, field: 'interval' });
    }
    for (let index = 0; index < 2; index += 1) {
      const check = validateParameterValue(key, rawInterval[index], { unit });
      if (!check.ok) {
        return validationFailure(check.reason, { key, field: 'interval' });
      }
    }
    interval = Object.freeze([rawInterval[0], rawInterval[1]]);
    if (interval[0] > interval[1]) {
      if (status !== ESTIMATOR_STATUS.UNIDENTIFIED
        || !Array.isArray(fields.get('reasons'))
        || !fields.get('reasons').includes(ESTIMATOR_REASONS.INVERTED_ESTIMATOR_INTERVAL)) {
        return validationFailure(ESTIMATOR_REASONS.INVALID_INTERVAL, { key, field: 'interval' });
      }
    }
    if (status !== ESTIMATOR_STATUS.CANDIDATE && status !== ESTIMATOR_STATUS.UNIDENTIFIED) {
      return validationFailure(ESTIMATOR_REASONS.CANDIDATE_INVALID, { key, field: 'interval' });
    }
  }
  if (status === ESTIMATOR_STATUS.CANDIDATE) {
    const hasValue = value !== null && value !== undefined;
    if (!hasValue && interval === null) {
      return validationFailure(ESTIMATOR_REASONS.CANDIDATE_INVALID, { key, field: 'value' });
    }
    if (interval !== null && interval[0] > interval[1]) {
      return validationFailure(ESTIMATOR_REASONS.INVALID_INTERVAL, { key, field: 'interval' });
    }
  } else if (value !== null && value !== undefined) {
    return validationFailure(ESTIMATOR_REASONS.CANDIDATE_INVALID, { key, field: 'value' });
  }
  for (const name of ['accepted', 'refused']) {
    if (!fields.has(name) || fields.get(name) === undefined || fields.get(name) === null) continue;
    const list = fields.get(name);
    if (!Array.isArray(list) || list.length > ESTIMATOR_LIMITS.maxCandidateBounds) {
      return validationFailure(ESTIMATOR_REASONS.CANDIDATE_LIMIT, { key, field: name });
    }
    for (let index = 0; index < list.length; index += 1) {
      if (!(index in list)) {
        return validationFailure(ESTIMATOR_REASONS.CANDIDATE_INVALID, { key, field: name });
      }
      const check = validateParameterValue(key, list[index], { unit });
      if (!check.ok) {
        return validationFailure(check.reason, { key, field: name });
      }
    }
  }
  return Object.freeze({ ok: true, reason: null, key, unit, status });
}

/**
 * Atomically validate a non-empty candidate list against the catalog: any
 * failure rejects the whole set with closed reasons and `accepted: []` (no
 * partial application). Duplicate keys are refused with `DUPLICATE_KEY`.
 */
export function validateEstimatorCandidates(candidates) {
  const fail = (reason, errors) => Object.freeze({
    ok: false,
    reason,
    reasons: Object.freeze([...new Set(errors.map((entry) => entry.reason))]),
    errors: Object.freeze(errors),
    accepted: Object.freeze([]),
    rejected: Object.freeze(errors),
    allOrNothing: true,
  });
  if (!Array.isArray(candidates)) {
    return fail(ESTIMATOR_REASONS.INVALID_INPUT, Object.freeze([
      Object.freeze({ index: -1, key: null, reason: ESTIMATOR_REASONS.INVALID_INPUT }),
    ]));
  }
  if (candidates.length === 0) {
    return fail(ESTIMATOR_REASONS.ENTRIES_EMPTY, Object.freeze([
      Object.freeze({ index: -1, key: null, reason: ESTIMATOR_REASONS.ENTRIES_EMPTY }),
    ]));
  }
  if (candidates.length > ESTIMATOR_LIMITS.maxCandidateBounds) {
    return fail(ESTIMATOR_REASONS.CANDIDATE_LIMIT, Object.freeze([
      Object.freeze({ index: -1, key: null, reason: ESTIMATOR_REASONS.CANDIDATE_LIMIT }),
    ]));
  }
  const errors = [];
  const seenKeys = new Set();
  for (let index = 0; index < candidates.length; index += 1) {
    if (!(index in candidates)) {
      errors.push(Object.freeze({ index, key: null, reason: ESTIMATOR_REASONS.INVALID_INPUT }));
      continue;
    }
    const candidate = candidates[index];
    let key = null;
    if (candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)) {
      let rawKey;
      try {
        rawKey = candidate.key;
      } catch {
        rawKey = undefined;
      }
      if (typeof rawKey === 'string') key = rawKey;
    }
    if (key !== null && seenKeys.has(key)) {
      errors.push(Object.freeze({ index, key, reason: ESTIMATOR_REASONS.DUPLICATE_KEY }));
    } else if (key !== null) {
      seenKeys.add(key);
    }
    const validation = validateEstimatorCandidate(candidate);
    if (!validation.ok) {
      errors.push(Object.freeze({
        index,
        key: validation.key ?? key,
        reason: validation.reason,
        field: validation.field ?? null,
      }));
    }
  }
  if (errors.length > 0) {
    return fail(errors[0].reason, errors);
  }
  return Object.freeze({
    ok: true,
    reason: null,
    reasons: Object.freeze([]),
    errors: Object.freeze([]),
    accepted: Object.freeze([...candidates]),
    rejected: Object.freeze([]),
    allOrNothing: true,
  });
}

/**
 * Project an estimator candidate to the exact field set accepted by PBI 294's
 * `evaluateEvidenceConfidence` / `ledger.evaluateConfidence` (which rejects
 * unknown candidate fields and non-evidence reason tokens).
 */
export function toConfidenceCandidate(candidate) {
  const inspected = inspectPlainRecord(candidate);
  if (!inspected.ok) return null;
  const fields = inspected.fields;
  if (typeof fields.get('key') !== 'string' || typeof fields.get('status') !== 'string') return null;
  const out = {
    key: fields.get('key'),
    status: fields.get('status'),
  };
  if (fields.has('value')) out.value = fields.get('value');
  if (fields.has('interval')) {
    const interval = fields.get('interval');
    out.interval = Array.isArray(interval) ? Object.freeze([interval[0], interval[1]]) : null;
  }
  if (typeof fields.get('unit') === 'string') out.unit = fields.get('unit');
  if (typeof fields.get('uncertainty') === 'string'
    && Object.values(UNCERTAINTY_LEVELS).includes(fields.get('uncertainty'))) {
    out.uncertainty = fields.get('uncertainty');
  }
  const contexts = fields.get('contexts');
  if (Array.isArray(contexts)) out.contexts = Object.freeze([...contexts]);
  const reasons = fields.get('reasons');
  if (Array.isArray(reasons)) {
    out.reasons = Object.freeze(reasons.filter((reason) => EVIDENCE_REASON_SET.has(reason)));
  }
  const accepted = fields.get('accepted');
  if (Array.isArray(accepted) && accepted.length > 0) out.accepted = Object.freeze([...accepted]);
  const refused = fields.get('refused');
  if (Array.isArray(refused) && refused.length > 0) out.refused = Object.freeze([...refused]);
  return deepFreeze(out);
}

function refuseContext(ctx, reason, details) {
  return makeRefusedCandidate(ctx.key, ctx.definition, ctx.meta, ctx.threshold, reason, details);
}

/* -------------------------------------------------------------------------- */
/* Opportunity fact grouping and coverage cross-checks                        */
/* -------------------------------------------------------------------------- */

function deriveFactState(row) {
  if (row.state !== undefined) return row.state;
  if (row.outcome !== undefined && row.outcome !== null) return OPPORTUNITY_STATES.RESOLVED;
  return OPPORTUNITY_STATES.ENTERED;
}

function groupOpportunityFacts(ctx, expectedKind) {
  const counts = {
    certainAll: 0,
    successAll: 0,
    failureAll: 0,
    incompleteAll: 0,
    truncatedAll: 0,
    enteredAll: 0,
    learningEligibleCertainAll: 0,
  };
  const spec = OUTCOME_BY_KIND[expectedKind];
  const uniqueMap = new Map();
  const rows = [];
  let duplicates = 0;
  let kindMismatch = 0;
  for (const rawRow of ctx.facts) {
    if (rawRow.kind === undefined) {
      return makeError(ESTIMATOR_REASONS.MISSING_FIELD, { field: 'kind', index: rawRow.__index });
    }
    const row = rawRow;
    if (row.kind !== expectedKind) {
      kindMismatch += 1;
      recordExclusion(ctx, ESTIMATOR_REASONS.KIND_MISMATCH);
      continue;
    }
    const state = deriveFactState(row);
    let outcome = null;
    if (state === OPPORTUNITY_STATES.RESOLVED) {
      if (row.outcome === undefined || row.outcome === null) {
        return makeError(ESTIMATOR_REASONS.MISSING_FIELD, { field: 'outcome', index: row.__index });
      }
      if (typeof row.outcome !== 'string' || !KIND_OUTCOMES[expectedKind].has(row.outcome)) {
        return makeError(ESTIMATOR_REASONS.INVALID_OUTCOME, { field: 'outcome', index: row.__index });
      }
      outcome = row.outcome;
    } else if (row.outcome !== undefined && row.outcome !== null) {
      return makeError(ESTIMATOR_REASONS.INVALID_OUTCOME, { field: 'outcome', index: row.__index });
    }
    const identity = defaultIdentity(row, row.__index);
    if (uniqueMap.has(identity)) {
      duplicates += 1;
      continue;
    }
    row.__identity = identity;
    row.__state = state;
    row.__outcome = outcome;
    uniqueMap.set(identity, row);
    rows.push(row);
  }
  for (const row of rows) {
    if (row.__state === OPPORTUNITY_STATES.RESOLVED) {
      counts.certainAll += 1;
      if (row.__outcome === spec.success) counts.successAll += 1;
      else if (row.__outcome === spec.failure) counts.failureAll += 1;
      if (row.learningEligible !== false) counts.learningEligibleCertainAll += 1;
    } else if (row.__state === OPPORTUNITY_STATES.TRUNCATED) {
      counts.truncatedAll += 1;
      counts.incompleteAll += 1;
    } else {
      counts.enteredAll += 1;
      counts.incompleteAll += 1;
    }
  }
  return {
    ok: true,
    rows,
    duplicates,
    kindMismatch,
    counts,
  };
}

function checkCoverage(ctx, kind, group) {
  const denominators = ctx.denominators;
  if (denominators === null) {
    return { ok: true, entry: null, incompleteFromDenominator: null };
  }
  const entry = denominators.byKind[kind] ?? null;
  if (entry === null) {
    return { ok: true, entry: null, incompleteFromDenominator: null };
  }
  const counts = group.counts;
  if (entry.certain !== undefined && entry.certain !== counts.certainAll) {
    if (counts.certainAll < entry.certain) {
      return {
        ok: false,
        type: 'INSUFFICIENT',
        reason: kind === OPPORTUNITY_KINDS.STOP
          ? ESTIMATOR_REASONS.MISSING_STOP_COVERAGE
          : ESTIMATOR_REASONS.INCOMPLETE_CERTAIN_COVERAGE,
        entry,
      };
    }
    return { ok: false, type: 'REFUSED', reason: ESTIMATOR_REASONS.DENOMINATOR_MISMATCH, entry };
  }
  if (entry.success !== undefined && entry.success !== counts.successAll) {
    return { ok: false, type: 'REFUSED', reason: ESTIMATOR_REASONS.DENOMINATOR_MISMATCH, entry };
  }
  if (entry.failure !== undefined && entry.failure !== counts.failureAll) {
    return { ok: false, type: 'REFUSED', reason: ESTIMATOR_REASONS.DENOMINATOR_MISMATCH, entry };
  }
  return {
    ok: true,
    entry,
    incompleteFromDenominator: isNonNegativeSafeInteger(entry.incomplete) ? entry.incomplete : null,
  };
}

function emitCoverageFailure(ctx, group, coverage, diagnostics) {
  ctx.factSummary = emptyFactSummary(ctx.threshold);
  ctx.contributingCount = 0;
  ctx.sourceSegments = collectSourceSegments(group.rows, ctx.evidenceInfo);
  return emitCandidate(ctx, {
    status: coverage.type === 'REFUSED'
      ? ESTIMATOR_STATUS.REFUSED
      : ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE,
    reason: coverage.reason,
    reasons: [coverage.reason],
    sufficient: false,
    diagnostics,
  });
}

function countIncompleteStates(rows) {
  let truncated = 0;
  let entered = 0;
  for (const row of rows) {
    if (row.__state === OPPORTUNITY_STATES.TRUNCATED) truncated += 1;
    else if (row.__state === OPPORTUNITY_STATES.ENTERED) entered += 1;
  }
  return { truncated, entered, incomplete: truncated + entered };
}

/* -------------------------------------------------------------------------- */
/* Family 1: speed and pacing                                                 */
/* -------------------------------------------------------------------------- */

function estimateSpeedDelta(ctx, expectedRoadKind) {
  const eligible = [];
  for (const row of ctx.facts) {
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    if (row.leaderBound === true || row.blocked === true) {
      recordExclusion(ctx, ESTIMATOR_REASONS.LEADER_BOUND_EXCLUDED);
      continue;
    }
    if (row.roadKind === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_ROAD_KIND);
      continue;
    }
    if (row.roadKind !== expectedRoadKind) {
      recordExclusion(ctx, ESTIMATOR_REASONS.ROAD_KIND_MISMATCH);
      continue;
    }
    if (row.speedMps === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_SPEED_SAMPLE);
      continue;
    }
    if (row.postedLimitMps === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_POSTED_LIMIT);
      continue;
    }
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    sampleCount: rows.length,
    roadKind: expectedRoadKind,
    excludedCount: sumReasonMap(ctx.excludedByReason),
  };
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  const values = rows.map((row) => row.speedMps - row.postedLimitMps);
  const median = makeMedian(values);
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: median,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      medianRawDeltaMps: median,
      sampleCount: rows.length,
    },
  });
}

function estimateCurveLateralAccel(ctx) {
  const eligible = [];
  for (const row of ctx.facts) {
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    const intentional = row.intentional === true
      || (row.intentional === undefined && row.preferenceUsable === true);
    if (!intentional) {
      recordExclusion(ctx, ESTIMATOR_REASONS.NON_INTENTIONAL_FEATURE);
      continue;
    }
    if (row.capabilityLimited === true
      || row.evidenceUse === 'LOWER_BOUND_ONLY'
      || row.preferenceUsable === false) {
      recordExclusion(ctx, ESTIMATOR_REASONS.CAPABILITY_LIMITED);
      continue;
    }
    if (row.curveRadiusM === undefined || !(row.curveRadiusM > 0)) {
      recordExclusion(ctx, ESTIMATOR_REASONS.CURVE_RADIUS_REQUIRED);
      continue;
    }
    if (row.lateralFraction === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_LATERAL_FEATURE);
      continue;
    }
    if (row.classMaxLateralAcceleration === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_CLASS_CAPABILITY);
      continue;
    }
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    sampleCount: rows.length,
    excludedCount: sumReasonMap(ctx.excludedByReason),
  };
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  const reconstructed = rows.map((row) => row.lateralFraction * row.classMaxLateralAcceleration);
  const median = makeMedian(reconstructed);
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: median,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      medianRawLateralAccelMps2: median,
      reconstructedSamples: rows.length,
    },
  });
}

function estimateIntersectionApproachSpeed(ctx) {
  const eligible = [];
  for (const row of ctx.facts) {
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    if (row.stopRequired === true) {
      recordExclusion(ctx, ESTIMATOR_REASONS.STOP_REQUIRED_EXCLUDED);
      continue;
    }
    if (row.stopRequired !== false) {
      recordExclusion(ctx, ESTIMATOR_REASONS.STOP_NOT_REQUIRED_UNKNOWN);
      continue;
    }
    if (row.speedMps === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_SPEED_SAMPLE);
      continue;
    }
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    sampleCount: rows.length,
    excludedCount: sumReasonMap(ctx.excludedByReason),
  };
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  const median = makeMedian(rows.map((row) => row.speedMps));
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: median,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      medianApproachSpeedRawMps: median,
    },
  });
}

function dispatchSpeedPacing(ctx) {
  if (ctx.key === 'speed_delta_urban') return estimateSpeedDelta(ctx, ROAD_KINDS.URBAN);
  if (ctx.key === 'speed_delta_residential') return estimateSpeedDelta(ctx, ROAD_KINDS.RESIDENTIAL);
  if (ctx.key === 'curve_lateral_accel') return estimateCurveLateralAccel(ctx);
  return estimateIntersectionApproachSpeed(ctx);
}

/* -------------------------------------------------------------------------- */
/* Family 2: acceleration and braking                                         */
/* -------------------------------------------------------------------------- */

function estimateAccelerationPreference(ctx) {
  const isAcceleration = ctx.key === 'desired_acceleration';
  const fractionField = isAcceleration ? 'accelerationFraction' : 'decelerationFraction';
  const capField = isAcceleration ? 'classMaxAcceleration' : 'classMaxBraking';
  const rawField = isAcceleration ? 'rawAccelerationMps2' : 'rawDecelerationMps2';
  const missingFractionReason = isAcceleration
    ? ESTIMATOR_REASONS.MISSING_ACCELERATION_FRACTION
    : ESTIMATOR_REASONS.MISSING_DECELERATION_FRACTION;
  const referenceCeiling = isAcceleration
    ? ctx.referenceClass.classMaxAcceleration
    : ctx.referenceClass.classMaxBraking;
  const eligible = [];
  for (const row of ctx.facts) {
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    const intentional = row.intentional === true || row.preferenceUsable === true;
    if (!intentional) {
      recordExclusion(ctx, ESTIMATOR_REASONS.NON_INTENTIONAL_FEATURE);
      continue;
    }
    if (row.capabilityLimited === true
      || row.evidenceUse === 'LOWER_BOUND_ONLY'
      || row.preferenceUsable === false) {
      recordExclusion(ctx, ESTIMATOR_REASONS.CAPABILITY_LIMITED);
      continue;
    }
    if (row[fractionField] === undefined) {
      recordExclusion(ctx, missingFractionReason);
      continue;
    }
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    sampleCount: rows.length,
    excludedCount: sumReasonMap(ctx.excludedByReason),
    referenceClassId: ctx.referenceClass.classId,
    referenceCeiling,
  };
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  const fractions = rows.map((row) => row[fractionField]);
  const p50 = trimmedNearestRankP50(fractions);
  const rawSiAvailable = [];
  for (const row of rows) {
    if (row[rawField] !== undefined) rawSiAvailable.push(row[rawField]);
    else if (row[capField] !== undefined) rawSiAvailable.push(row[fractionField] * row[capField]);
  }
  const rawSiP50 = rawSiAvailable.length > 0
    ? trimmedNearestRankP50(rawSiAvailable).value
    : null;
  const rawValue = p50.value * referenceCeiling;
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: rawValue,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      p50NormalizedFraction: p50.value,
      trimmedCount: p50.trimmedCount,
      rawSiP50Mps2: rawSiP50,
      tailFraction: ESTIMATOR_LIMITS.trimmedTailFraction,
    },
  });
}

function estimateAccelerationJerk(ctx) {
  const eligible = [];
  for (const row of ctx.facts) {
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    if (row.saturated === true
      || row.mechanicalSaturation === true
      || row.capabilityLimited === true) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MECHANICAL_SATURATION_EXCLUDED);
      continue;
    }
    let jerk;
    if (row.jerkMps3 !== undefined) {
      jerk = row.jerkMps3;
    } else if (row.accelerationMps2 !== undefined && row.previousAccelerationMps2 !== undefined) {
      const deltaTicks = row.deltaTicks ?? 1;
      jerk = (row.accelerationMps2 - row.previousAccelerationMps2) / (deltaTicks / TICK_HZ);
    } else {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_JERK_SAMPLE);
      continue;
    }
    row.__value = Math.abs(jerk);
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    sampleCount: rows.length,
    excludedCount: sumReasonMap(ctx.excludedByReason),
    deltaTimeSeconds: FIXED_DT,
  };
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  const values = rows.map((row) => row.__value);
  const p50 = trimmedNearestRankP50(values);
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: p50.value,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      p50AbsJerkMps3: p50.value,
      trimmedCount: p50.trimmedCount,
      tailFraction: ESTIMATOR_LIMITS.trimmedTailFraction,
    },
  });
}

function estimateBrakeReactionDelay(ctx) {
  const eligible = [];
  for (const row of ctx.facts) {
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    const observable = row.observability !== undefined
      ? row.observability.observable === true
      : row.observable === true;
    if (!observable) {
      recordExclusion(ctx, ESTIMATOR_REASONS.STIMULUS_NOT_OBSERVABLE);
      continue;
    }
    if (row.preferenceUsable === false) {
      recordExclusion(ctx, ESTIMATOR_REASONS.REACTION_NOT_PREFERENCE_USABLE);
      continue;
    }
    if (row.outcome !== undefined && row.outcome !== null
      && row.outcome !== 'ACCEPTED' && row.outcome !== 'OBSERVED') {
      recordExclusion(ctx, ESTIMATOR_REASONS.REACTION_NOT_ACCEPTED);
      continue;
    }
    if (row.reactionTicks === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_REACTION_TICKS);
      continue;
    }
    row.__value = row.reactionTicks / TICK_HZ;
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    sampleCount: rows.length,
    excludedCount: sumReasonMap(ctx.excludedByReason),
  };
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  const values = rows.map((row) => row.__value);
  const median = makeMedian(values);
  const medianTicks = makeMedian(rows.map((row) => row.reactionTicks));
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: median,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      medianReactionSecondsRaw: median,
      medianReactionTicksRaw: medianTicks,
    },
  });
}

function dispatchLongitudinal(ctx) {
  if (ctx.key === 'desired_acceleration' || ctx.key === 'comfort_deceleration') {
    return estimateAccelerationPreference(ctx);
  }
  if (ctx.key === 'acceleration_jerk') return estimateAccelerationJerk(ctx);
  return estimateBrakeReactionDelay(ctx);
}

/* -------------------------------------------------------------------------- */
/* Family 3: following and distances                                          */
/* -------------------------------------------------------------------------- */

function distinctSpeedCount(rows) {
  const speeds = [...new Set(rows.map((row) => row.speedMps).filter(isFiniteNumber))].sort((a, b) => a - b);
  let count = 0;
  let previous = null;
  for (const speed of speeds) {
    if (previous === null || speed - previous > 1e-9) count += 1;
    previous = speed;
  }
  return count;
}

function leaderChangeSplitsFor(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (typeof row.opportunityId !== 'string') continue;
    const key = `${row.opportunityId}\u0000${row.occurrence ?? 0}`;
    if (!groups.has(key)) groups.set(key, new Set());
    if (typeof row.leaderId === 'string' && row.leaderId.length > 0) {
      groups.get(key).add(row.leaderId);
    }
  }
  let splits = 0;
  for (const leaders of groups.values()) {
    if (leaders.size > 1) splits += leaders.size - 1;
  }
  return splits;
}

function solveOrdinaryLeastSquares(points) {
  const n = points.length;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (const point of points) {
    sumX += point.x;
    sumY += point.y;
    sumXX += point.x * point.x;
    sumXY += point.x * point.y;
  }
  const denominator = n * sumXX - sumX * sumX;
  if (Math.abs(denominator) <= 1e-12) return null;
  const slope = (n * sumXY - sumX * sumY) / denominator;
  const intercept = (sumY - slope * sumX) / n;
  let squaredError = 0;
  for (const point of points) {
    const residual = point.y - (intercept + slope * point.x);
    squaredError += residual * residual;
  }
  const residualRmsM = Math.sqrt(squaredError / n);
  const xs = points.map((point) => point.x).sort((a, b) => a - b);
  return {
    slope,
    intercept,
    residualRmsM,
    n,
    speedMinMps: xs[0],
    speedMaxMps: xs[xs.length - 1],
  };
}

function estimateFollowingHeadway(ctx) {
  const eligible = [];
  for (const row of ctx.facts) {
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC', 'LEADER'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    if (row.context !== undefined && row.context !== 'LEADER_FOLLOWING' && row.context !== 'LEADER') {
      recordExclusion(ctx, ESTIMATOR_REASONS.CONTEXT_MISMATCH);
      continue;
    }
    if (row.gapM === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_GAP);
      continue;
    }
    if (row.speedMps === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_SPEED_FOR_HEADWAY);
      continue;
    }
    if (row.speedMps < ESTIMATOR_LIMITS.standstillSpeedThresholdMps) {
      recordExclusion(ctx, ESTIMATOR_REASONS.NOT_MOVING_EXCLUDED);
      continue;
    }
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible, followingIdentity);
  const factSummary = summarizeFacts(ctx.threshold, rows, { identityOf: followingIdentity });
  finalizeFactContext(ctx, rows, factSummary, rows);
  const splits = leaderChangeSplitsFor(rows);
  const baseDiagnostics = {
    sampleCount: rows.length,
    excludedCount: sumReasonMap(ctx.excludedByReason),
    leaderChangeSplits: splits,
  };

  const evidenceBlocksHeadway = ctx.evidenceInfo !== null
    && (ctx.evidenceInfo.state === EVIDENCE_STATES.NO_EVIDENCE
      || ctx.evidenceInfo.state === EVIDENCE_STATES.EXCLUDED);
  if (!evidenceBlocksHeadway && rows.length > 0 && distinctSpeedCount(rows) < 2) {
    return emitCandidate(ctx, {
      status: ESTIMATOR_STATUS.UNIDENTIFIED,
      reason: ESTIMATOR_REASONS.WEAK_IDENTIFICATION_SPEED_VARIATION_REQUIRED,
      reasons: [ESTIMATOR_REASONS.WEAK_IDENTIFICATION_SPEED_VARIATION_REQUIRED],
      sufficient: ctx.evidenceInfo !== null
        ? ctx.evidenceInfo.state === EVIDENCE_STATES.READY
        : factSummary.sufficient,
      contributingCount: rows.length,
      diagnostics: {
        ...baseDiagnostics,
        distinctSpeeds: distinctSpeedCount(rows),
        fit: null,
      },
    });
  }
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics: baseDiagnostics,
    });
  }
  const fit = solveOrdinaryLeastSquares(rows.map((row) => ({ x: row.speedMps, y: row.gapM })));
  if (fit === null) {
    return emitCandidate(ctx, {
      status: ESTIMATOR_STATUS.UNIDENTIFIED,
      reason: ESTIMATOR_REASONS.WEAK_IDENTIFICATION_SPEED_VARIATION_REQUIRED,
      reasons: [ESTIMATOR_REASONS.WEAK_IDENTIFICATION_SPEED_VARIATION_REQUIRED],
      sufficient: true,
      contributingCount: rows.length,
      diagnostics: { ...baseDiagnostics, distinctSpeeds: distinctSpeedCount(rows), fit: null },
    });
  }
  const fitDiagnostics = {
    ...baseDiagnostics,
    distinctSpeeds: distinctSpeedCount(rows),
    fit: {
      slope: fit.slope,
      intercept: fit.intercept,
      residualRmsM: fit.residualRmsM,
      sampleCount: fit.n,
      speedMinMps: fit.speedMinMps,
      speedMaxMps: fit.speedMaxMps,
    },
  };
  if (fit.slope < 0 || fit.intercept < 0) {
    return emitCandidate(ctx, {
      status: ESTIMATOR_STATUS.UNIDENTIFIED,
      reason: ESTIMATOR_REASONS.NEGATIVE_FITTED_COEFFICIENT,
      reasons: [ESTIMATOR_REASONS.NEGATIVE_FITTED_COEFFICIENT],
      sufficient: true,
      contributingCount: rows.length,
      diagnostics: fitDiagnostics,
    });
  }
  const rawValue = ctx.key === 'following_time_headway' ? fit.slope : fit.intercept;
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: rawValue,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: fitDiagnostics,
  });
}

function estimateQueueStandstillGap(ctx) {
  const eligible = [];
  for (const row of ctx.facts) {
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC', 'LEADER'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    if (row.context !== undefined
      && row.context !== 'QUEUE_STANDSTILL'
      && row.context !== 'LEADER_QUEUE') {
      recordExclusion(ctx, ESTIMATOR_REASONS.CONTEXT_MISMATCH);
      continue;
    }
    if (row.gapM === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_GAP);
      continue;
    }
    const egoSpeed = row.egoSpeedMps ?? row.speedMps;
    const leaderSpeed = row.leaderSpeedMps;
    if (egoSpeed === undefined || leaderSpeed === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_STANDSTILL_SPEEDS);
      continue;
    }
    if (egoSpeed >= ESTIMATOR_LIMITS.standstillSpeedThresholdMps
      || leaderSpeed >= ESTIMATOR_LIMITS.standstillSpeedThresholdMps) {
      recordExclusion(ctx, ESTIMATOR_REASONS.NOT_STANDSTILL_EXCLUDED);
      continue;
    }
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible, followingIdentity);
  const factSummary = summarizeFacts(ctx.threshold, rows, { identityOf: followingIdentity });
  finalizeFactContext(ctx, rows, factSummary, rows);
  const splits = leaderChangeSplitsFor(rows);
  const diagnostics = {
    sampleCount: rows.length,
    excludedCount: sumReasonMap(ctx.excludedByReason),
    leaderChangeSplits: splits,
    standstillThresholdMps: ESTIMATOR_LIMITS.standstillSpeedThresholdMps,
  };
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  const median = makeMedian(rows.map((row) => row.gapM));
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: median,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      medianStandstillGapRawM: median,
    },
  });
}

function estimateFollowingSpeedGain(ctx) {
  const eligible = [];
  for (const row of ctx.facts) {
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC', 'LEADER'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    if (row.context !== undefined && row.context !== 'LEADER_FOLLOWING' && row.context !== 'LEADER') {
      recordExclusion(ctx, ESTIMATOR_REASONS.CONTEXT_MISMATCH);
      continue;
    }
    if (row.speedGainPerSecond === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_SEPARATE_SPEED_GAIN_FACT);
      continue;
    }
    if (row.speedMps === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_SPEED_FOR_HEADWAY);
      continue;
    }
    if (row.speedMps < ESTIMATOR_LIMITS.standstillSpeedThresholdMps) {
      recordExclusion(ctx, ESTIMATOR_REASONS.NOT_MOVING_EXCLUDED);
      continue;
    }
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible, followingIdentity);
  const factSummary = summarizeFacts(ctx.threshold, rows, { identityOf: followingIdentity });
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    sampleCount: rows.length,
    excludedCount: sumReasonMap(ctx.excludedByReason),
    leaderChangeSplits: leaderChangeSplitsFor(rows),
  };
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  const median = makeMedian(rows.map((row) => row.speedGainPerSecond));
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: median,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      medianSpeedGainRawPerSecond: median,
    },
  });
}

function dispatchFollowing(ctx) {
  if (ctx.key === 'following_time_headway' || ctx.key === 'following_min_gap') {
    return estimateFollowingHeadway(ctx);
  }
  if (ctx.key === 'queue_standstill_gap') return estimateQueueStandstillGap(ctx);
  return estimateFollowingSpeedGain(ctx);
}

/* -------------------------------------------------------------------------- */
/* Family 4: traffic signals                                                  */
/* -------------------------------------------------------------------------- */

function estimateRedStopProbability(ctx) {
  const group = groupOpportunityFacts(ctx, OPPORTUNITY_KINDS.RED);
  if (!group.ok) return refuseContext(ctx, group.reason, { field: group.field, index: group.index });
  const coverage = checkCoverage(ctx, OPPORTUNITY_KINDS.RED, group);
  const baseDiagnostics = {
    kind: OPPORTUNITY_KINDS.RED,
    certainFacts: group.counts.certainAll,
    successFacts: group.counts.successAll,
    failureFacts: group.counts.failureAll,
    duplicates: group.duplicates,
  };
  if (!coverage.ok) {
    return emitCoverageFailure(ctx, group, coverage, {
      ...baseDiagnostics,
      cumulativeIncomplete: coverage.entry?.incomplete ?? null,
    });
  }
  let truncated = 0;
  let entered = 0;
  const eligible = [];
  for (const row of group.rows) {
    if (row.__state !== OPPORTUNITY_STATES.RESOLVED) {
      if (row.__state === OPPORTUNITY_STATES.TRUNCATED) truncated += 1;
      else entered += 1;
      recordExclusion(ctx, ESTIMATOR_REASONS.INCOMPLETE_OPPORTUNITY);
      continue;
    }
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const heldCount = rows.filter((row) => row.__outcome === 'HELD').length;
  const crossedCount = rows.length - heldCount;
  const diagnostics = {
    ...baseDiagnostics,
    certainCount: rows.length,
    heldCount,
    crossedCount,
    denominator: rows.length,
    truncatedRedFacts: truncated,
    enteredRedFacts: entered,
    incompleteRedFacts: truncated + entered,
    cumulativeIncomplete: coverage.incompleteFromDenominator,
    excludedCount: sumReasonMap(ctx.excludedByReason),
  };
  if (rows.length === 0) {
    const ledgerBlocks = ctx.evidenceInfo !== null
      && (ctx.evidenceInfo.state === EVIDENCE_STATES.NO_EVIDENCE
        || ctx.evidenceInfo.state === EVIDENCE_STATES.EXCLUDED);
    if (!ledgerBlocks && ctx.rawFactsCount > 0) {
      return emitCandidate(ctx, {
        status: ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE,
        reason: ESTIMATOR_REASONS.ZERO_CERTAIN_RED_DENOMINATOR,
        reasons: [ESTIMATOR_REASONS.ZERO_CERTAIN_RED_DENOMINATOR],
        sufficient: false,
        contributingCount: 0,
        diagnostics,
      });
    }
    const gate = resolveSufficiencyGate(ctx, rows, factSummary);
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: 0,
      diagnostics,
    });
  }
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: heldCount / rows.length,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      probabilityRaw: heldCount / rows.length,
    },
  });
}

function estimateGreenStartDelay(ctx) {
  const group = groupOpportunityFacts(ctx, OPPORTUNITY_KINDS.GREEN);
  if (!group.ok) return refuseContext(ctx, group.reason, { field: group.field, index: group.index });
  const coverage = checkCoverage(ctx, OPPORTUNITY_KINDS.GREEN, group);
  const baseDiagnostics = {
    kind: OPPORTUNITY_KINDS.GREEN,
    certainFacts: group.counts.certainAll,
    successFacts: group.counts.successAll,
    failureFacts: group.counts.failureAll,
    duplicates: group.duplicates,
  };
  if (!coverage.ok) {
    return emitCoverageFailure(ctx, group, coverage, baseDiagnostics);
  }
  let truncated = 0;
  let entered = 0;
  let blockedGreenDepartures = 0;
  const eligible = [];
  for (const row of group.rows) {
    if (row.__state !== OPPORTUNITY_STATES.RESOLVED) {
      if (row.__state === OPPORTUNITY_STATES.TRUNCATED) truncated += 1;
      else entered += 1;
      recordExclusion(ctx, ESTIMATOR_REASONS.INCOMPLETE_OPPORTUNITY);
      continue;
    }
    const usability = usabilityExclusion(row, {
      allowedLabels: ['FREE_TRAFFIC', 'BLOCKED_GREEN'],
    });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    const blocked = row.label === 'BLOCKED_GREEN'
      || row.blocked === true
      || row.blockedByLeader === true;
    if (blocked) {
      blockedGreenDepartures += 1;
      recordExclusion(ctx, ESTIMATOR_REASONS.BLOCKED_GREEN_EXCLUDED);
      continue;
    }
    if (row.__outcome !== 'RELEASED') {
      recordExclusion(ctx, ESTIMATOR_REASONS.GREEN_NOT_RELEASED);
      continue;
    }
    if (row.onsetTick === undefined || row.responseTick === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_DEPARTURE_TICKS);
      continue;
    }
    if (row.responseTick < row.onsetTick) {
      return refuseContext(ctx, ESTIMATOR_REASONS.INVALID_TICKS, {
        field: 'responseTick',
        index: row.__index,
      });
    }
    row.__value = (row.responseTick - row.onsetTick) / TICK_HZ;
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    ...baseDiagnostics,
    unblockedDepartureCount: rows.length,
    blockedGreenDepartures,
    truncatedGreenFacts: truncated,
    enteredGreenFacts: entered,
    incompleteGreenFacts: truncated + entered,
    excludedCount: sumReasonMap(ctx.excludedByReason),
  };
  if (rows.length === 0) {
    const ledgerBlocks = ctx.evidenceInfo !== null
      && (ctx.evidenceInfo.state === EVIDENCE_STATES.NO_EVIDENCE
        || ctx.evidenceInfo.state === EVIDENCE_STATES.EXCLUDED);
    if (!ledgerBlocks && ctx.rawFactsCount > 0 && blockedGreenDepartures > 0) {
      return emitCandidate(ctx, {
        status: ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE,
        reason: ESTIMATOR_REASONS.NO_UNBLOCKED_GREEN_DEPARTURES,
        reasons: [ESTIMATOR_REASONS.NO_UNBLOCKED_GREEN_DEPARTURES],
        sufficient: false,
        contributingCount: 0,
        diagnostics,
      });
    }
    const gate = resolveSufficiencyGate(ctx, rows, factSummary);
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: 0,
      diagnostics,
    });
  }
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  let sum = 0;
  for (const row of rows) sum += row.__value;
  const mean = sum / rows.length;
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: mean,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      meanStartDelaySecondsRaw: mean,
    },
  });
}

function estimateRedStopLineOffset(ctx) {
  const group = groupOpportunityFacts(ctx, OPPORTUNITY_KINDS.RED);
  if (!group.ok) return refuseContext(ctx, group.reason, { field: group.field, index: group.index });
  const coverage = checkCoverage(ctx, OPPORTUNITY_KINDS.RED, group);
  const baseDiagnostics = {
    kind: OPPORTUNITY_KINDS.RED,
    certainFacts: group.counts.certainAll,
    duplicates: group.duplicates,
  };
  if (!coverage.ok) {
    return emitCoverageFailure(ctx, group, coverage, baseDiagnostics);
  }
  let truncated = 0;
  let entered = 0;
  const eligible = [];
  for (const row of group.rows) {
    if (row.__state !== OPPORTUNITY_STATES.RESOLVED) {
      if (row.__state === OPPORTUNITY_STATES.TRUNCATED) truncated += 1;
      else entered += 1;
      recordExclusion(ctx, ESTIMATOR_REASONS.INCOMPLETE_OPPORTUNITY);
      continue;
    }
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    if (row.__outcome !== 'HELD') {
      recordExclusion(ctx, ESTIMATOR_REASONS.NOT_STOPPED_AT_RED);
      continue;
    }
    if (row.stopLineOffsetM === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_STOP_LINE_OFFSET);
      continue;
    }
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    ...baseDiagnostics,
    sampleCount: rows.length,
    truncatedRedFacts: truncated,
    enteredRedFacts: entered,
    incompleteRedFacts: truncated + entered,
    excludedCount: sumReasonMap(ctx.excludedByReason),
  };
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  let sum = 0;
  for (const row of rows) sum += row.stopLineOffsetM;
  const mean = sum / rows.length;
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: mean,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      meanOffsetRawM: mean,
    },
  });
}

function estimateLateRedBrakeThreshold(ctx) {
  const group = groupOpportunityFacts(ctx, OPPORTUNITY_KINDS.RED);
  if (!group.ok) return refuseContext(ctx, group.reason, { field: group.field, index: group.index });
  const coverage = checkCoverage(ctx, OPPORTUNITY_KINDS.RED, group);
  const baseDiagnostics = {
    kind: OPPORTUNITY_KINDS.RED,
    certainFacts: group.counts.certainAll,
    duplicates: group.duplicates,
  };
  if (!coverage.ok) {
    return emitCoverageFailure(ctx, group, coverage, baseDiagnostics);
  }
  let truncated = 0;
  let entered = 0;
  const eligible = [];
  for (const row of group.rows) {
    if (row.__state !== OPPORTUNITY_STATES.RESOLVED) {
      if (row.__state === OPPORTUNITY_STATES.TRUNCATED) truncated += 1;
      else entered += 1;
      recordExclusion(ctx, ESTIMATOR_REASONS.INCOMPLETE_OPPORTUNITY);
      continue;
    }
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    if (row.brakeHorizonSeconds === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_BRAKE_HORIZON);
      continue;
    }
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    ...baseDiagnostics,
    sampleCount: rows.length,
    truncatedRedFacts: truncated,
    enteredRedFacts: entered,
    incompleteRedFacts: truncated + entered,
    excludedCount: sumReasonMap(ctx.excludedByReason),
  };
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  let sum = 0;
  for (const row of rows) sum += row.brakeHorizonSeconds;
  const mean = sum / rows.length;
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: mean,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      meanBrakeHorizonRawSeconds: mean,
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Family 5: STOP and priority                                                */
/* -------------------------------------------------------------------------- */

function estimateStopFullProbability(ctx) {
  const group = groupOpportunityFacts(ctx, OPPORTUNITY_KINDS.STOP);
  if (!group.ok) return refuseContext(ctx, group.reason, { field: group.field, index: group.index });
  const coverage = checkCoverage(ctx, OPPORTUNITY_KINDS.STOP, group);
  const baseDiagnostics = {
    kind: OPPORTUNITY_KINDS.STOP,
    certainFacts: group.counts.certainAll,
    successFacts: group.counts.successAll,
    failureFacts: group.counts.failureAll,
    duplicates: group.duplicates,
  };
  if (!coverage.ok) {
    return emitCoverageFailure(ctx, group, coverage, baseDiagnostics);
  }
  let truncated = 0;
  let entered = 0;
  let eligibleCertainCount = 0;
  const causeCounts = { LEADER: 0, QUEUE: 0, BLOCKED: 0 };
  const compliance = [];
  for (const row of group.rows) {
    if (row.__state !== OPPORTUNITY_STATES.RESOLVED) {
      if (row.__state === OPPORTUNITY_STATES.TRUNCATED) truncated += 1;
      else entered += 1;
      recordExclusion(ctx, ESTIMATOR_REASONS.INCOMPLETE_OPPORTUNITY);
      continue;
    }
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    eligibleCertainCount += 1;
    if (row.stopCause === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_STOP_CAUSE);
      continue;
    }
    if (row.stopCause !== STOP_CAUSES.STOP_LINE) {
      causeCounts[row.stopCause] = (causeCounts[row.stopCause] ?? 0) + 1;
      recordExclusion(ctx, ESTIMATOR_REASONS.NON_STOP_LINE_CAUSE);
      continue;
    }
    compliance.push(row);
  }
  const rows = dedupeFacts(compliance);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    ...baseDiagnostics,
    eligibleCertainCount,
    complianceDenominator: rows.length,
    coverageDenominator: eligibleCertainCount,
    nonComplianceCauses: causeCounts,
    truncatedStopFacts: truncated,
    enteredStopFacts: entered,
    incompleteStopFacts: truncated + entered,
    excludedCount: sumReasonMap(ctx.excludedByReason),
  };
  if (rows.length === 0) {
    const ledgerBlocks = ctx.evidenceInfo !== null
      && (ctx.evidenceInfo.state === EVIDENCE_STATES.NO_EVIDENCE
        || ctx.evidenceInfo.state === EVIDENCE_STATES.EXCLUDED);
    if (!ledgerBlocks && ctx.rawFactsCount > 0) {
      return emitCandidate(ctx, {
        status: ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE,
        reason: ESTIMATOR_REASONS.ZERO_ELIGIBLE_STOP_DENOMINATOR,
        reasons: [ESTIMATOR_REASONS.ZERO_ELIGIBLE_STOP_DENOMINATOR],
        sufficient: false,
        contributingCount: 0,
        diagnostics,
      });
    }
    const gate = resolveSufficiencyGate(ctx, rows, factSummary);
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: 0,
      diagnostics,
    });
  }
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  let completeStops = 0;
  let rollingStopCount = 0;
  for (const row of rows) {
    if (row.rollingStop === true) rollingStopCount += 1;
    if (row.__outcome === 'STOPPED' && row.rollingStop !== true) completeStops += 1;
  }
  const probability = completeStops / rows.length;
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: probability,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      complianceDenominator: rows.length,
      completeStops,
      rollingStopCount,
      probabilityRaw: probability,
    },
  });
}

function estimateStopDwellTime(ctx) {
  const group = groupOpportunityFacts(ctx, OPPORTUNITY_KINDS.STOP);
  if (!group.ok) return refuseContext(ctx, group.reason, { field: group.field, index: group.index });
  const coverage = checkCoverage(ctx, OPPORTUNITY_KINDS.STOP, group);
  const baseDiagnostics = {
    kind: OPPORTUNITY_KINDS.STOP,
    certainFacts: group.counts.certainAll,
    duplicates: group.duplicates,
  };
  if (!coverage.ok) {
    return emitCoverageFailure(ctx, group, coverage, baseDiagnostics);
  }
  let truncated = 0;
  let entered = 0;
  const eligible = [];
  for (const row of group.rows) {
    if (row.__state !== OPPORTUNITY_STATES.RESOLVED) {
      if (row.__state === OPPORTUNITY_STATES.TRUNCATED) truncated += 1;
      else entered += 1;
      recordExclusion(ctx, ESTIMATOR_REASONS.INCOMPLETE_OPPORTUNITY);
      continue;
    }
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    if (row.stopCause !== undefined && row.stopCause !== STOP_CAUSES.STOP_LINE) {
      recordExclusion(ctx, ESTIMATOR_REASONS.NON_STOP_LINE_CAUSE);
      continue;
    }
    if (row.__outcome !== 'STOPPED' || row.rollingStop === true) {
      recordExclusion(ctx, ESTIMATOR_REASONS.NOT_COMPLETE_STOP);
      continue;
    }
    if (row.dwellTicks === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_DWELL_TICKS);
      continue;
    }
    row.__value = row.dwellTicks / TICK_HZ;
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    ...baseDiagnostics,
    sampleCount: rows.length,
    truncatedStopFacts: truncated,
    enteredStopFacts: entered,
    incompleteStopFacts: truncated + entered,
    excludedCount: sumReasonMap(ctx.excludedByReason),
  };
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  const median = makeMedian(rows.map((row) => row.__value));
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: median,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      medianDwellSecondsRaw: median,
    },
  });
}

function estimateStopLineOffset(ctx) {
  const group = groupOpportunityFacts(ctx, OPPORTUNITY_KINDS.STOP);
  if (!group.ok) return refuseContext(ctx, group.reason, { field: group.field, index: group.index });
  const coverage = checkCoverage(ctx, OPPORTUNITY_KINDS.STOP, group);
  const baseDiagnostics = {
    kind: OPPORTUNITY_KINDS.STOP,
    certainFacts: group.counts.certainAll,
    duplicates: group.duplicates,
  };
  if (!coverage.ok) {
    return emitCoverageFailure(ctx, group, coverage, baseDiagnostics);
  }
  let truncated = 0;
  let entered = 0;
  const eligible = [];
  for (const row of group.rows) {
    if (row.__state !== OPPORTUNITY_STATES.RESOLVED) {
      if (row.__state === OPPORTUNITY_STATES.TRUNCATED) truncated += 1;
      else entered += 1;
      recordExclusion(ctx, ESTIMATOR_REASONS.INCOMPLETE_OPPORTUNITY);
      continue;
    }
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    if (row.stopCause !== undefined && row.stopCause !== STOP_CAUSES.STOP_LINE) {
      recordExclusion(ctx, ESTIMATOR_REASONS.NON_STOP_LINE_CAUSE);
      continue;
    }
    if (row.__outcome !== 'STOPPED' || row.rollingStop === true) {
      recordExclusion(ctx, ESTIMATOR_REASONS.NOT_COMPLETE_STOP);
      continue;
    }
    if (row.stopLineOffsetM === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_STOP_LINE_OFFSET);
      continue;
    }
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    ...baseDiagnostics,
    sampleCount: rows.length,
    truncatedStopFacts: truncated,
    enteredStopFacts: entered,
    incompleteStopFacts: truncated + entered,
    excludedCount: sumReasonMap(ctx.excludedByReason),
  };
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  const median = makeMedian(rows.map((row) => row.stopLineOffsetM));
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: median,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      medianStopLineOffsetRawM: median,
    },
  });
}

function estimateYieldTimeGap(ctx) {
  const group = groupOpportunityFacts(ctx, OPPORTUNITY_KINDS.YIELD);
  if (!group.ok) return refuseContext(ctx, group.reason, { field: group.field, index: group.index });
  const coverage = checkCoverage(ctx, OPPORTUNITY_KINDS.YIELD, group);
  const baseDiagnostics = {
    kind: OPPORTUNITY_KINDS.YIELD,
    certainFacts: group.counts.certainAll,
    successFacts: group.counts.successAll,
    failureFacts: group.counts.failureAll,
    duplicates: group.duplicates,
  };
  if (!coverage.ok) {
    return emitCoverageFailure(ctx, group, coverage, baseDiagnostics);
  }
  let truncated = 0;
  let entered = 0;
  const eligible = [];
  for (const row of group.rows) {
    if (row.__state !== OPPORTUNITY_STATES.RESOLVED) {
      if (row.__state === OPPORTUNITY_STATES.TRUNCATED) truncated += 1;
      else entered += 1;
      recordExclusion(ctx, ESTIMATOR_REASONS.INCOMPLETE_OPPORTUNITY);
      continue;
    }
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    if (row.priorityGapSeconds === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_PRIORITY_GAP);
      continue;
    }
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    ...baseDiagnostics,
    sampleCount: rows.length,
    truncatedYieldFacts: truncated,
    enteredYieldFacts: entered,
    incompleteYieldFacts: truncated + entered,
    excludedCount: sumReasonMap(ctx.excludedByReason),
  };
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  const accepted = rows
    .filter((row) => row.__outcome === 'PROCEEDED')
    .map((row) => row.priorityGapSeconds)
    .sort((a, b) => a - b);
  const refused = rows
    .filter((row) => row.__outcome === 'YIELDED')
    .map((row) => row.priorityGapSeconds)
    .sort((a, b) => a - b);
  if (accepted.length === 0) {
    return emitCandidate(ctx, {
      status: ESTIMATOR_STATUS.UNIDENTIFIED,
      reason: ESTIMATOR_REASONS.NO_ACCEPTED_GAPS,
      reasons: [ESTIMATOR_REASONS.NO_ACCEPTED_GAPS],
      sufficient: true,
      contributingCount: rows.length,
      acceptedRaw: [],
      refusedRaw: refused,
      diagnostics: {
        ...diagnostics,
        acceptedCount: 0,
        refusedCount: refused.length,
        maxRefusedRaw: refused[refused.length - 1] ?? null,
        minAcceptedRaw: null,
        inverted: false,
      },
    });
  }
  if (refused.length === 0) {
    const minAccepted = accepted[0];
    return emitCandidate(ctx, {
      status: ESTIMATOR_STATUS.CANDIDATE,
      valueRaw: minAccepted,
      bound: ESTIMATOR_BOUNDS.OBSERVED_LOWER_BOUND,
      sufficient: true,
      contributingCount: rows.length,
      acceptedRaw: accepted,
      refusedRaw: [],
      diagnostics: {
        ...diagnostics,
        acceptedCount: accepted.length,
        refusedCount: 0,
        minAcceptedRaw: minAccepted,
        maxRefusedRaw: null,
        inverted: false,
      },
    });
  }
  const maxRefused = refused[refused.length - 1];
  const minAccepted = accepted[0];
  const inverted = maxRefused > minAccepted;
  const intervalRaw = [maxRefused, minAccepted];
  if (inverted) {
    return emitCandidate(ctx, {
      status: ESTIMATOR_STATUS.UNIDENTIFIED,
      reason: ESTIMATOR_REASONS.INVERTED_ESTIMATOR_INTERVAL,
      reasons: [ESTIMATOR_REASONS.INVERTED_ESTIMATOR_INTERVAL],
      intervalRaw,
      acceptedRaw: accepted,
      refusedRaw: refused,
      sufficient: true,
      contributingCount: rows.length,
      diagnostics: {
        ...diagnostics,
        acceptedCount: accepted.length,
        refusedCount: refused.length,
        minAcceptedRaw: minAccepted,
        maxRefusedRaw: maxRefused,
        inverted: true,
      },
    });
  }
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    intervalRaw,
    bound: ESTIMATOR_BOUNDS.BOUNDED_INTERVAL,
    acceptedRaw: accepted,
    refusedRaw: refused,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      acceptedCount: accepted.length,
      refusedCount: refused.length,
      minAcceptedRaw: minAccepted,
      maxRefusedRaw: maxRefused,
      inverted: false,
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Family 6: lane change and overtaking                                       */
/* -------------------------------------------------------------------------- */

function estimateLaneChangeBound(ctx) {
  const group = groupOpportunityFacts(ctx, OPPORTUNITY_KINDS.LANE_CHANGE);
  if (!group.ok) return refuseContext(ctx, group.reason, { field: group.field, index: group.index });
  const coverage = checkCoverage(ctx, OPPORTUNITY_KINDS.LANE_CHANGE, group);
  const baseDiagnostics = {
    kind: OPPORTUNITY_KINDS.LANE_CHANGE,
    certainFacts: group.counts.certainAll,
    successFacts: group.counts.successAll,
    failureFacts: group.counts.failureAll,
    duplicates: group.duplicates,
    routeRequiredExcluded: 0,
  };
  if (!coverage.ok) {
    return emitCoverageFailure(ctx, group, coverage, baseDiagnostics);
  }
  const fieldName = ctx.key === 'lane_change_front_gap'
    ? 'frontGapM'
    : ctx.key === 'lane_change_back_gap'
      ? 'backGapM'
      : 'speedGainMps';
  const missingReason = ctx.key === 'lane_change_front_gap'
    ? ESTIMATOR_REASONS.MISSING_FRONT_GAP
    : ctx.key === 'lane_change_back_gap'
      ? ESTIMATOR_REASONS.MISSING_BACK_GAP
      : ESTIMATOR_REASONS.MISSING_SPEED_GAIN;
  let truncated = 0;
  let entered = 0;
  let routeRequiredExcluded = 0;
  const eligible = [];
  for (const row of group.rows) {
    if (row.routeRequired === true) {
      routeRequiredExcluded += 1;
      continue;
    }
    if (row.__state !== OPPORTUNITY_STATES.RESOLVED) {
      if (row.__state === OPPORTUNITY_STATES.TRUNCATED) truncated += 1;
      else entered += 1;
      recordExclusion(ctx, ESTIMATOR_REASONS.INCOMPLETE_OPPORTUNITY);
      continue;
    }
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    if (row[fieldName] === undefined) {
      recordExclusion(ctx, missingReason);
      continue;
    }
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    ...baseDiagnostics,
    routeRequiredExcluded,
    sampleCount: rows.length,
    truncatedLaneChangeFacts: truncated,
    enteredLaneChangeFacts: entered,
    incompleteLaneChangeFacts: truncated + entered,
    excludedCount: sumReasonMap(ctx.excludedByReason),
  };
  if (rows.length === 0) {
    const ledgerBlocks = ctx.evidenceInfo !== null
      && (ctx.evidenceInfo.state === EVIDENCE_STATES.NO_EVIDENCE
        || ctx.evidenceInfo.state === EVIDENCE_STATES.EXCLUDED);
    if (!ledgerBlocks && ctx.rawFactsCount > 0
      && routeRequiredExcluded > 0 && ctx.excludedPrimaryReason === null) {
      return emitCandidate(ctx, {
        status: ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE,
        reason: ESTIMATOR_REASONS.NO_OPTIONAL_LANE_CHANGES,
        reasons: [ESTIMATOR_REASONS.NO_OPTIONAL_LANE_CHANGES],
        sufficient: false,
        contributingCount: 0,
        diagnostics,
      });
    }
    const gate = resolveSufficiencyGate(ctx, rows, factSummary);
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: 0,
      diagnostics,
    });
  }
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  const completed = rows
    .filter((row) => row.__outcome === 'COMPLETED')
    .map((row) => row[fieldName])
    .sort((a, b) => a - b);
  const aborted = rows
    .filter((row) => row.__outcome === 'ABORTED')
    .map((row) => row[fieldName])
    .sort((a, b) => a - b);
  if (completed.length === 0) {
    return emitCandidate(ctx, {
      status: ESTIMATOR_STATUS.UNIDENTIFIED,
      reason: ESTIMATOR_REASONS.NO_COMPLETED_LANE_CHANGES,
      reasons: [ESTIMATOR_REASONS.NO_COMPLETED_LANE_CHANGES],
      sufficient: true,
      contributingCount: rows.length,
      acceptedRaw: [],
      refusedRaw: aborted,
      diagnostics: {
        ...diagnostics,
        completedCount: 0,
        abortedCount: aborted.length,
        minCompletedRaw: null,
        maxAbortedRaw: aborted[aborted.length - 1] ?? null,
        inverted: false,
      },
    });
  }
  if (aborted.length === 0) {
    const minCompleted = completed[0];
    return emitCandidate(ctx, {
      status: ESTIMATOR_STATUS.CANDIDATE,
      valueRaw: minCompleted,
      bound: ESTIMATOR_BOUNDS.OBSERVED_LOWER_BOUND,
      sufficient: true,
      contributingCount: rows.length,
      acceptedRaw: completed,
      refusedRaw: [],
      diagnostics: {
        ...diagnostics,
        completedCount: completed.length,
        abortedCount: 0,
        minCompletedRaw: minCompleted,
        maxAbortedRaw: null,
        inverted: false,
      },
    });
  }
  const maxAborted = aborted[aborted.length - 1];
  const minCompleted = completed[0];
  const inverted = maxAborted > minCompleted;
  const intervalRaw = [maxAborted, minCompleted];
  if (inverted) {
    return emitCandidate(ctx, {
      status: ESTIMATOR_STATUS.UNIDENTIFIED,
      reason: ESTIMATOR_REASONS.INVERTED_ESTIMATOR_INTERVAL,
      reasons: [ESTIMATOR_REASONS.INVERTED_ESTIMATOR_INTERVAL],
      intervalRaw,
      acceptedRaw: completed,
      refusedRaw: aborted,
      sufficient: true,
      contributingCount: rows.length,
      diagnostics: {
        ...diagnostics,
        completedCount: completed.length,
        abortedCount: aborted.length,
        minCompletedRaw: minCompleted,
        maxAbortedRaw: maxAborted,
        inverted: true,
      },
    });
  }
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    intervalRaw,
    bound: ESTIMATOR_BOUNDS.BOUNDED_INTERVAL,
    acceptedRaw: completed,
    refusedRaw: aborted,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      completedCount: completed.length,
      abortedCount: aborted.length,
      minCompletedRaw: minCompleted,
      maxAbortedRaw: maxAborted,
      inverted: false,
    },
  });
}

function estimateLaneChangeCooldown(ctx) {
  const group = groupOpportunityFacts(ctx, OPPORTUNITY_KINDS.LANE_CHANGE);
  if (!group.ok) return refuseContext(ctx, group.reason, { field: group.field, index: group.index });
  const coverage = checkCoverage(ctx, OPPORTUNITY_KINDS.LANE_CHANGE, group);
  const baseDiagnostics = {
    kind: OPPORTUNITY_KINDS.LANE_CHANGE,
    certainFacts: group.counts.certainAll,
    successFacts: group.counts.successAll,
    failureFacts: group.counts.failureAll,
    duplicates: group.duplicates,
    routeRequiredExcluded: 0,
  };
  if (!coverage.ok) {
    return emitCoverageFailure(ctx, group, coverage, baseDiagnostics);
  }
  let truncated = 0;
  let entered = 0;
  let routeRequiredExcluded = 0;
  const eligible = [];
  for (const row of group.rows) {
    if (row.routeRequired === true) {
      routeRequiredExcluded += 1;
      continue;
    }
    if (row.__state !== OPPORTUNITY_STATES.RESOLVED) {
      if (row.__state === OPPORTUNITY_STATES.TRUNCATED) truncated += 1;
      else entered += 1;
      recordExclusion(ctx, ESTIMATOR_REASONS.INCOMPLETE_OPPORTUNITY);
      continue;
    }
    const usability = usabilityExclusion(row, { allowedLabels: ['FREE_TRAFFIC'] });
    if (usability !== null) {
      recordExclusion(ctx, usability);
      continue;
    }
    if (row.__outcome !== 'COMPLETED') {
      recordExclusion(ctx, ESTIMATOR_REASONS.NOT_COMPLETED);
      continue;
    }
    if (row.cooldownTicks === undefined) {
      recordExclusion(ctx, ESTIMATOR_REASONS.MISSING_TICK_GAP);
      continue;
    }
    row.__value = row.cooldownTicks / TICK_HZ;
    eligible.push(row);
  }
  const rows = dedupeFacts(eligible);
  const factSummary = summarizeFacts(ctx.threshold, rows);
  finalizeFactContext(ctx, rows, factSummary, rows);
  const diagnostics = {
    ...baseDiagnostics,
    routeRequiredExcluded,
    sampleCount: rows.length,
    truncatedLaneChangeFacts: truncated,
    enteredLaneChangeFacts: entered,
    incompleteLaneChangeFacts: truncated + entered,
    excludedCount: sumReasonMap(ctx.excludedByReason),
  };
  if (rows.length === 0) {
    const ledgerBlocks = ctx.evidenceInfo !== null
      && (ctx.evidenceInfo.state === EVIDENCE_STATES.NO_EVIDENCE
        || ctx.evidenceInfo.state === EVIDENCE_STATES.EXCLUDED);
    if (!ledgerBlocks && ctx.rawFactsCount > 0
      && routeRequiredExcluded > 0 && ctx.excludedPrimaryReason === null) {
      return emitCandidate(ctx, {
        status: ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE,
        reason: ESTIMATOR_REASONS.NO_OPTIONAL_LANE_CHANGES,
        reasons: [ESTIMATOR_REASONS.NO_OPTIONAL_LANE_CHANGES],
        sufficient: false,
        contributingCount: 0,
        diagnostics,
      });
    }
    const gate = resolveSufficiencyGate(ctx, rows, factSummary);
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: 0,
      diagnostics,
    });
  }
  const gate = resolveSufficiencyGate(ctx, rows, factSummary);
  if (!gate.ok) {
    return emitCandidate(ctx, {
      status: gate.status,
      reason: gate.reason,
      reasons: gate.reasons,
      sufficient: gate.sufficient,
      contributingCount: rows.length,
      diagnostics,
    });
  }
  const median = makeMedian(rows.map((row) => row.__value));
  const medianTicks = makeMedian(rows.map((row) => row.cooldownTicks));
  return emitCandidate(ctx, {
    status: ESTIMATOR_STATUS.CANDIDATE,
    valueRaw: median,
    sufficient: true,
    contributingCount: rows.length,
    diagnostics: {
      ...diagnostics,
      medianCooldownSecondsRaw: median,
      medianCooldownTicksRaw: medianTicks,
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Entry points                                                               */
/* -------------------------------------------------------------------------- */

function dispatchSignals(ctx) {
  if (ctx.key === 'red_stop_probability') return estimateRedStopProbability(ctx);
  if (ctx.key === 'green_start_delay') return estimateGreenStartDelay(ctx);
  if (ctx.key === 'red_stop_line_offset') return estimateRedStopLineOffset(ctx);
  return estimateLateRedBrakeThreshold(ctx);
}

function dispatchStopAndYield(ctx) {
  if (ctx.key === 'stop_full_probability') return estimateStopFullProbability(ctx);
  if (ctx.key === 'stop_dwell_time') return estimateStopDwellTime(ctx);
  if (ctx.key === 'stop_line_offset') return estimateStopLineOffset(ctx);
  return estimateYieldTimeGap(ctx);
}

function dispatchLaneChange(ctx) {
  if (ctx.key === 'lane_change_cooldown') return estimateLaneChangeCooldown(ctx);
  return estimateLaneChangeBound(ctx);
}

function runEstimator(key, input) {
  const definition = getParameter(key);
  const meta = ESTIMATOR_META[key];
  const threshold = getSufficiencyThresholds(key);
  const parsed = readSufficiencyInput(meta.family, key, input);
  if (!parsed.ok) {
    return makeRefusedCandidate(key, definition, meta, threshold, parsed.reason, {
      field: parsed.field ?? null,
      index: parsed.index ?? null,
    });
  }
  const ctx = makeContext(key, definition, meta, threshold, parsed);
  switch (meta.family) {
    case ESTIMATOR_FAMILIES.SPEED_PACING:
      return dispatchSpeedPacing(ctx);
    case ESTIMATOR_FAMILIES.LONGITUDINAL:
      return dispatchLongitudinal(ctx);
    case ESTIMATOR_FAMILIES.FOLLOWING:
      return dispatchFollowing(ctx);
    case ESTIMATOR_FAMILIES.SIGNALS:
      return dispatchSignals(ctx);
    case ESTIMATOR_FAMILIES.STOP_YIELD:
      return dispatchStopAndYield(ctx);
    default:
      return dispatchLaneChange(ctx);
  }
}

function invalidKeyCandidate(key, reason) {
  return makeRefusedCandidate(
    typeof key === 'string' ? key : null,
    null,
    null,
    null,
    reason,
    {},
  );
}

function runFamily(key, expectedFamily, input) {
  if (typeof key !== 'string') return invalidKeyCandidate(key, ESTIMATOR_REASONS.INVALID_KEY);
  const definition = getParameter(key);
  if (definition === null) return invalidKeyCandidate(key, ESTIMATOR_REASONS.KEY_UNKNOWN);
  if (definition.stage !== 'M' || definition.initialLearningTarget !== true) {
    return makeRefusedCandidate(
      key,
      definition,
      null,
      null,
      ESTIMATOR_REASONS.KEY_EXTENSION_STAGE,
      {},
    );
  }
  const meta = ESTIMATOR_META[key];
  if (meta.family !== expectedFamily) {
    return makeRefusedCandidate(
      key,
      definition,
      meta,
      getSufficiencyThresholds(key),
      ESTIMATOR_REASONS.KEY_FAMILY_MISMATCH,
      { expectedFamily, actualFamily: meta.family },
    );
  }
  return runEstimator(key, input);
}

/**
 * Estimate one V1 M key from `{ key?, evidence?, facts?, denominators?,
 * referenceClass? }`. Always returns a deeply frozen candidate (never throws
 * on malformed input); unknown/R keys return a `REFUSED` candidate with a
 * closed reason. Never mutates input, evidence ledger, catalog or profile.
 */
export function estimateKey(key, input) {
  if (typeof key !== 'string') return invalidKeyCandidate(key, ESTIMATOR_REASONS.INVALID_KEY);
  const definition = getParameter(key);
  if (definition === null) return invalidKeyCandidate(key, ESTIMATOR_REASONS.KEY_UNKNOWN);
  if (definition.stage !== 'M' || definition.initialLearningTarget !== true) {
    return makeRefusedCandidate(
      key,
      definition,
      null,
      null,
      ESTIMATOR_REASONS.KEY_EXTENSION_STAGE,
      {},
    );
  }
  return runEstimator(key, input);
}

export function estimateSpeedPacing(key, input) {
  return runFamily(key, ESTIMATOR_FAMILIES.SPEED_PACING, input);
}

export function estimateLongitudinal(key, input) {
  return runFamily(key, ESTIMATOR_FAMILIES.LONGITUDINAL, input);
}

export function estimateFollowing(key, input) {
  return runFamily(key, ESTIMATOR_FAMILIES.FOLLOWING, input);
}

export function estimateSignals(key, input) {
  return runFamily(key, ESTIMATOR_FAMILIES.SIGNALS, input);
}

export function estimateStopYield(key, input) {
  return runFamily(key, ESTIMATOR_FAMILIES.STOP_YIELD, input);
}

export const estimateStopAndYield = estimateStopYield;

export function estimateLaneChange(key, input) {
  return runFamily(key, ESTIMATOR_FAMILIES.LANE_CHANGE, input);
}

function batchRefusal(reason, errors) {
  const canonical = canonicalReason(reason, ESTIMATOR_REASONS.INVALID_INPUT);
  const frozenErrors = Object.freeze(errors);
  return deepFreeze({
    ok: false,
    version: ESTIMATORS_VERSION,
    schemaVersion: ESTIMATORS_SCHEMA_VERSION,
    units: ESTIMATORS_UNITS,
    tickHz: ESTIMATORS_TICK_HZ,
    reason: canonical,
    reasons: Object.freeze([...new Set(frozenErrors.map((entry) => entry.reason))]),
    errors: frozenErrors,
    candidates: Object.freeze([]),
    accepted: Object.freeze([]),
    rejected: frozenErrors,
    validation: Object.freeze({
      ok: false,
      checked: 0,
      rejected: frozenErrors.length,
      reason: canonical,
    }),
    keyCount: 0,
    expectedKeyCount: V1_PARAMETER_KEYS.length,
    allKeysCovered: false,
    published: false,
    mutatesProfile: false,
    evidenceLedgerMutated: false,
  });
}

/**
 * Estimate all 24 V1 M keys from a plain map of key -> per-key input. Missing
 * keys receive an empty input and produce `UNOBSERVED` candidates. Unknown or
 * reserved keys and internal candidate validation failures reject the entire
 * batch atomically (`candidates: []`, closed `reason`), never partially.
 */
export function estimateAll(inputsByKey = {}) {
  const source = inputsByKey === undefined || inputsByKey === null ? {} : inputsByKey;
  const inspected = inspectPlainRecord(source);
  if (!inspected.ok) {
    return batchRefusal(ESTIMATOR_REASONS.INVALID_INPUT, [
      Object.freeze({ index: -1, key: null, reason: ESTIMATOR_REASONS.INVALID_INPUT }),
    ]);
  }
  const validKeys = new Set(V1_PARAMETER_KEYS);
  const errors = [];
  for (const name of inspected.names) {
    if (validKeys.has(name)) continue;
    const parameter = getParameter(name);
    const reason = parameter !== null && parameter.stage === 'R'
      ? ESTIMATOR_REASONS.KEY_EXTENSION_STAGE
      : ESTIMATOR_REASONS.KEY_UNKNOWN;
    errors.push(Object.freeze({ index: -1, key: name, reason }));
  }
  if (errors.length > 0) return batchRefusal(errors[0].reason, errors);
  const candidates = [];
  for (const key of V1_PARAMETER_KEYS) {
    const input = inspected.fields.has(key) ? inspected.fields.get(key) : undefined;
    candidates.push(estimateKey(key, input));
  }
  const validation = validateEstimatorCandidates(candidates);
  if (!validation.ok) return batchRefusal(validation.reason, validation.errors);
  const frozenCandidates = Object.freeze(candidates);
  return deepFreeze({
    ok: true,
    version: ESTIMATORS_VERSION,
    schemaVersion: ESTIMATORS_SCHEMA_VERSION,
    units: ESTIMATORS_UNITS,
    tickHz: ESTIMATORS_TICK_HZ,
    reason: null,
    reasons: Object.freeze([]),
    errors: Object.freeze([]),
    candidates: frozenCandidates,
    accepted: frozenCandidates,
    rejected: Object.freeze([]),
    validation: Object.freeze({
      ok: true,
      checked: frozenCandidates.length,
      rejected: 0,
      reason: null,
    }),
    keyCount: frozenCandidates.length,
    expectedKeyCount: V1_PARAMETER_KEYS.length,
    allKeysCovered: frozenCandidates.length === V1_PARAMETER_KEYS.length,
    published: false,
    mutatesProfile: false,
    evidenceLedgerMutated: false,
  });
}
