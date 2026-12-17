/**
 * Per-parameter evidence ledger, effective observation count, sufficiency
 * thresholds, confidence, uncertainty and contradiction handling (PBI 294).
 *
 * Invariants: pure CPU ES module with no DOM, renderer, audio, wall clock,
 * timer, network, `Math.random` or per-tick JSON. All timing uses the
 * authoritative fixed 120 Hz tick (`ticks / 120`); frame/sample counts and
 * cadence never enter episode identity or effective observation count. The
 * ledger consumes resolved, learning-eligible opportunities with a matching
 * free-traffic eligibility window, a usable artifact prefix and matching
 * identity; external-constraint/excluded windows, capability-limited lower
 * bounds and unobservable reactions have no path to evidence. Deduplication is
 * by `(opportunityId, occurrence)`: repeated observations of one occurrence
 * update the same episode keeping the maximum exposure. Correlated episodes
 * (`correlatedWith`) fold onto their most exposed member before weighting.
 *
 * Effective episode count folds frames per episode, folds correlated episodes,
 * weights each representative by `min(1, observedTicks / minimumEpisodeTicks)`
 * (per-key `minimumDurationS × 120` or the 30-tick floor), rounds to three
 * decimals for reporting and reports `exposureSeconds = representative ticks /
 * 120`. The confidence layer turns an evidence read model plus an estimator
 * candidate into closed states UNOBSERVED / WEAK / ZERO / OBSERVED, quality,
 * uncertainty and explicit contradiction indicators. Observed ZERO requires
 * sufficient evidence and an exact zero value; UNOBSERVED has no eligible
 * episode. Moderate contradiction keeps the value with interval, uncertainty
 * HIGH and quality penalty 0.6; severe contradiction forces WEAK, value null
 * and preserves the observed interval instead of hiding it in an average.
 *
 * Sufficiency thresholds are exposed per V1 M key for estimators and never
 * publish, activate or mutate profiles, jobs, versions or catalog capability
 * status. The ledger is bounded by a finite `maxEpisodes` cap (default 4096,
 * 32..4096), identity length limits, memory accounting and explicit refusal
 * codes; it never silently drops admitted episodes. All returned values are
 * deeply frozen; invalid input is rejected with closed reason codes rather
 * than guessed.
 *
 * Exports: versions/limits/closed vocabularies, sufficiency threshold helpers,
 * pure effective-count/qualification/confidence helpers and the bounded
 * `createEvidenceLedger(options)` factory.
 */

import { TICK_HZ, FIXED_DT } from './events.js';
import {
  EVIDENCE_REQUIREMENTS,
  PARAMETER_CATALOG_VERSION,
  PARAMETER_DEFINITIONS,
  PARAMETER_SCHEMA_VERSION,
  PARAMETER_UNITS,
  getParameter,
} from './parameters.js';
import {
  ELIGIBILITY_LABELS,
  OPPORTUNITY_KINDS,
  matchOpportunityWindow,
  validateOutcomeForKind,
} from './opportunities.js';

export const EVIDENCE_VERSION = '294-evidence-v1';
export const EVIDENCE_SCHEMA_VERSION = 1;
export const EVIDENCE_UNITS = PARAMETER_UNITS;
export const EVIDENCE_TICK_HZ = TICK_HZ;
export const EVIDENCE_FIXED_DT = FIXED_DT;

export const EVIDENCE_STATES = Object.freeze({
  NO_EVIDENCE: 'NO_EVIDENCE',
  INSUFFICIENT: 'INSUFFICIENT',
  READY: 'READY',
  EXCLUDED: 'EXCLUDED',
});
const EVIDENCE_STATE_VALUES = Object.freeze(Object.values(EVIDENCE_STATES));
const EVIDENCE_STATE_SET = new Set(EVIDENCE_STATE_VALUES);

export const CONFIDENCE_STATES = Object.freeze({
  UNOBSERVED: 'UNOBSERVED',
  WEAK: 'WEAK',
  ZERO: 'ZERO',
  OBSERVED: 'OBSERVED',
});

export const EPISODE_OUTCOMES = Object.freeze({
  OBSERVED: 'OBSERVED',
  ACCEPTED: 'ACCEPTED',
  REFUSED: 'REFUSED',
});
const EPISODE_OUTCOME_SET = new Set(Object.values(EPISODE_OUTCOMES));

export const CONTRADICTION_SEVERITIES = Object.freeze({
  NONE: 'NONE',
  MODERATE: 'MODERATE',
  SEVERE: 'SEVERE',
});

export const CONTRADICTION_REASONS = Object.freeze({
  ACCEPTED_AND_REFUSED_OVERLAP: 'ACCEPTED_AND_REFUSED_OVERLAP',
  CONTRADICTORY_EPISODE_VALUES: 'CONTRADICTORY_EPISODE_VALUES',
  DISPERSED_EPISODE_VALUES: 'DISPERSED_EPISODE_VALUES',
  INVERTED_ESTIMATOR_INTERVAL: 'INVERTED_ESTIMATOR_INTERVAL',
});

export const QUALITY_LEVELS = Object.freeze({
  NONE: 'NONE',
  LOW: 'LOW',
  MODERATE: 'MODERATE',
  HIGH: 'HIGH',
});

export const UNCERTAINTY_LEVELS = Object.freeze({
  NONE: 'NONE',
  LOW: 'LOW',
  MODERATE: 'MODERATE',
  HIGH: 'HIGH',
});
const UNCERTAINTY_LEVEL_SET = new Set(Object.values(UNCERTAINTY_LEVELS));

export const CONTRADICTION_THRESHOLDS = Object.freeze({
  moderateFraction: 0.15,
  severeFraction: 0.5,
  moderateQualityPenalty: 0.6,
});

export const QUALITY_THRESHOLDS = Object.freeze({
  high: 0.85,
  moderate: 0.6,
});

export const DEFAULT_MINIMUM_EPISODE_TICKS = 30;

/** Speed-band edges used for varied-speed evidence: LOW <5, MID <15, HIGH >=15 m/s. */
export const SPEED_BAND_EDGES = Object.freeze({
  lowUpperMps: 5,
  midUpperMps: 15,
});

export const EVIDENCE_LIMITS = Object.freeze({
  defaultMaxEpisodes: 4096,
  minMaxEpisodes: 32,
  maxMaxEpisodes: 4096,
  maxKeys: 80,
  opportunityIdCodeUnits: 256,
  segmentIdCodeUnits: 256,
  correlationIdCodeUnits: 128,
  maxCorrelationRefs: 4,
  episodeIdentityCodeUnits: 512,
  denseEpisodeBytes: 160,
  derivedEpisodeCeilingBytes: 160 + 512 * 2,
  defaultCeilingBytes: 4096 * (160 + 512 * 2),
  maxCeilingBytes: 4096 * (160 + 512 * 2),
  budgetBytes: 8 * 1024 * 1024,
  labelCodeUnits: 128,
  maxContexts: 32,
  maxCandidateReasons: 64,
  maxSourceSegments: 64,
  maxCandidateBounds: 4096,
});

/** Closed reason codes for qualification, ledger admission and confidence. */
export const EVIDENCE_REASONS = Object.freeze({
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_KEY: 'INVALID_KEY',
  KEY_UNKNOWN: 'KEY_UNKNOWN',
  KEY_EXTENSION_STAGE: 'KEY_EXTENSION_STAGE',
  KEY_MISMATCH: 'KEY_MISMATCH',
  INVALID_IDENTITY: 'INVALID_IDENTITY',
  IDENTITY_LIMIT: 'IDENTITY_LIMIT',
  IDENTITY_MISMATCH: 'IDENTITY_MISMATCH',
  INVALID_OCCURRENCE: 'INVALID_OCCURRENCE',
  INVALID_EXPOSURE: 'INVALID_EXPOSURE',
  INVALID_VALUE: 'INVALID_VALUE',
  INVALID_TICKS: 'INVALID_TICKS',
  INVALID_CORRELATION: 'INVALID_CORRELATION',
  CORRELATION_LIMIT: 'CORRELATION_LIMIT',
  INVALID_OUTCOME: 'INVALID_OUTCOME',
  OUTCOME_KIND_MISMATCH: 'OUTCOME_KIND_MISMATCH',
  INVALID_OPPORTUNITY: 'INVALID_OPPORTUNITY',
  OPPORTUNITY_NOT_RESOLVED: 'OPPORTUNITY_NOT_RESOLVED',
  OPPORTUNITY_NOT_LEARNING_ELIGIBLE: 'OPPORTUNITY_NOT_LEARNING_ELIGIBLE',
  INVALID_WINDOW: 'INVALID_WINDOW',
  SEGMENT_NOT_LEARNING: 'SEGMENT_NOT_LEARNING',
  SEGMENT_NOT_LEARNING_ELIGIBLE: 'SEGMENT_NOT_LEARNING_ELIGIBLE',
  WINDOW_EXCLUDED: 'WINDOW_EXCLUDED',
  WINDOW_EXTERNAL_CONSTRAINT: 'WINDOW_EXTERNAL_CONSTRAINT',
  WINDOW_NOT_ELIGIBLE: 'WINDOW_NOT_ELIGIBLE',
  INVALID_PREFIX: 'INVALID_PREFIX',
  PREFIX_NOT_ELIGIBLE: 'PREFIX_NOT_ELIGIBLE',
  FEATURE_REQUIRED: 'FEATURE_REQUIRED',
  CAPABILITY_LIMITED: 'CAPABILITY_LIMITED',
  NON_INTENTIONAL_FEATURE: 'NON_INTENTIONAL_FEATURE',
  CURVE_RADIUS_REQUIRED: 'CURVE_RADIUS_REQUIRED',
  STOP_REQUIRED_EXCLUDED: 'STOP_REQUIRED_EXCLUDED',
  STOP_NOT_REQUIRED_UNKNOWN: 'STOP_NOT_REQUIRED_UNKNOWN',
  STIMULUS_NOT_OBSERVABLE: 'STIMULUS_NOT_OBSERVABLE',
  REACTION_NOT_PREFERENCE_USABLE: 'REACTION_NOT_PREFERENCE_USABLE',
  REACTION_TICKS_REQUIRED: 'REACTION_TICKS_REQUIRED',
  REACTION_TICKS_INVALID: 'REACTION_TICKS_INVALID',
  INVALID_EVIDENCE: 'INVALID_EVIDENCE',
  INVALID_INTERVAL: 'INVALID_INTERVAL',
  UNIT_MISMATCH: 'UNIT_MISMATCH',
  VALUE_NOT_FINITE: 'VALUE_NOT_FINITE',
  INVALID_CANDIDATE: 'INVALID_CANDIDATE',
  CANDIDATE_LIMIT: 'CANDIDATE_LIMIT',
  EPISODE_LIMIT: 'EPISODE_LIMIT',
  DISPOSED: 'DISPOSED',
  NO_QUALIFYING_EVIDENCE: 'NO_QUALIFYING_EVIDENCE',
  MISSING_EPISODE_EXPOSURE: 'MISSING_EPISODE_EXPOSURE',
  EPISODE_DETAIL_MISMATCH: 'EPISODE_DETAIL_MISMATCH',
  MISSING_EVIDENCE_READ_MODEL: 'MISSING_EVIDENCE_READ_MODEL',
  SHORT_INTERVAL_BELOW_MINIMUM_EXPOSURE: 'SHORT_INTERVAL_BELOW_MINIMUM_EXPOSURE',
  CORRELATED_EPISODES_REDUCED_EFFECTIVE_COUNT: 'CORRELATED_EPISODES_REDUCED_EFFECTIVE_COUNT',
  INSUFFICIENT_EFFECTIVE_EPISODES: 'INSUFFICIENT_EFFECTIVE_EPISODES',
  INSUFFICIENT_DISTINCT_EPISODES_OR_VARIATION: 'INSUFFICIENT_DISTINCT_EPISODES_OR_VARIATION',
  BELOW_MIN_EXPOSURE: 'BELOW_MIN_EXPOSURE',
  VARIED_SPEEDS_REQUIRED: 'VARIED_SPEEDS_REQUIRED',
  NO_ESTIMATOR_CANDIDATE: 'NO_ESTIMATOR_CANDIDATE',
  ESTIMATOR_NOT_READY: 'ESTIMATOR_NOT_READY',
  NO_OBSERVED_VALUE: 'NO_OBSERVED_VALUE',
  CONTRADICTORY_EVIDENCE: 'CONTRADICTORY_EVIDENCE',
  ACCEPTED_AND_REFUSED_OVERLAP: 'ACCEPTED_AND_REFUSED_OVERLAP',
  CONTRADICTORY_EPISODE_VALUES: 'CONTRADICTORY_EPISODE_VALUES',
  DISPERSED_EPISODE_VALUES: 'DISPERSED_EPISODE_VALUES',
  INVERTED_ESTIMATOR_INTERVAL: 'INVERTED_ESTIMATOR_INTERVAL',
});
const EVIDENCE_REASON_VALUES = Object.freeze(Object.values(EVIDENCE_REASONS));
const EVIDENCE_REASON_SET = new Set(EVIDENCE_REASON_VALUES);

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isBoundedId(value, maxLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function inspectPlainRecord(value, reasons) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: reasons.NON_PLAIN_OBJECT };
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return { ok: false, reason: reasons.NON_PLAIN_OBJECT };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, reason: reasons.NON_PLAIN_OBJECT };
  }
  let symbols;
  let names;
  try {
    symbols = Object.getOwnPropertySymbols(value);
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: reasons.NON_PLAIN_OBJECT };
  }
  if (symbols.length > 0) return { ok: false, reason: reasons.SYMBOL_FIELD };
  const fields = new Map();
  for (const name of names) {
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: reasons.NON_PLAIN_OBJECT, field: name };
    }
    if (!desc) continue;
    if (desc.get || desc.set) {
      return { ok: false, reason: reasons.ACCESSOR_FIELD, field: name };
    }
    if (!desc.enumerable) {
      return { ok: false, reason: reasons.NON_ENUMERABLE_FIELD, field: name };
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

function refusal(reason, extras) {
  const out = { ok: false, reason };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return deepFreeze(out);
}

function success(extras) {
  const out = { ok: true, reason: null };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return out;
}

function makeConfigError(message, reason, Type = TypeError) {
  const error = new Type(`${message} (${reason})`);
  error.reason = reason;
  return error;
}

function roundTo(value, digits = 3) {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function zeroReasonMap() {
  const out = {};
  for (const reason of EVIDENCE_REASON_VALUES) out[reason] = 0;
  return out;
}

function copyReasonMap(source) {
  const out = {};
  for (const reason of EVIDENCE_REASON_VALUES) out[reason] = source[reason] ?? 0;
  return out;
}

function pushUnique(list, value) {
  if (typeof value !== 'string' || value.length === 0) return;
  if (!list.includes(value)) list.push(value);
}

/* -------------------------------------------------------------------------- */
/* Sufficiency thresholds (exposed to estimators; read-only)                  */
/* -------------------------------------------------------------------------- */

function buildThreshold(definition) {
  const evidence = definition.evidence;
  const minExposureTicks = evidence.minExposureTicks;
  const minimumEpisodeTicks = minExposureTicks === null || minExposureTicks === undefined
    ? DEFAULT_MINIMUM_EPISODE_TICKS
    : Math.max(DEFAULT_MINIMUM_EPISODE_TICKS, minExposureTicks);
  return Object.freeze({
    key: definition.key,
    unit: definition.unit,
    min: definition.min,
    max: definition.max,
    default: definition.default,
    parameterMin: definition.min,
    parameterMax: definition.max,
    context: evidence.context,
    channel: evidence.channel,
    minEpisodes: evidence.minEpisodes,
    minimumEffectiveEpisodes: evidence.minEpisodes,
    minDurationSeconds: evidence.minDurationSeconds,
    minExposureTicks,
    minimumEpisodeTicks,
    requirements: evidence.requirements,
    requiresVariedSpeeds: evidence.requirements.includes(EVIDENCE_REQUIREMENTS.VARIED_SPEEDS),
    moderateContradictionFraction: CONTRADICTION_THRESHOLDS.moderateFraction,
    severeContradictionFraction: CONTRADICTION_THRESHOLDS.severeFraction,
    catalogVersion: PARAMETER_CATALOG_VERSION,
    schemaVersion: PARAMETER_SCHEMA_VERSION,
    units: EVIDENCE_UNITS,
  });
}

const THRESHOLD_LIST = Object.freeze(
  PARAMETER_DEFINITIONS.map((definition) => buildThreshold(definition)),
);
const THRESHOLD_BY_KEY = new Map(THRESHOLD_LIST.map((threshold) => [threshold.key, threshold]));

/** Frozen per-key sufficiency thresholds keyed by the 24 V1 M parameter keys. */
export const EVIDENCE_THRESHOLDS = Object.freeze(
  Object.fromEntries(THRESHOLD_LIST.map((threshold) => [threshold.key, threshold])),
);

/** Return the frozen sufficiency threshold for a V1 M key, or null. */
export function getSufficiencyThresholds(key) {
  if (typeof key !== 'string') return null;
  return THRESHOLD_BY_KEY.get(key) ?? null;
}

/** Return frozen sufficiency thresholds for all 24 V1 M keys in catalog order. */
export function listSufficiencyThresholds() {
  return THRESHOLD_LIST;
}

function normalizeKeyToken(rawKey) {
  if (typeof rawKey !== 'string' || rawKey.length === 0) {
    return refusal(EVIDENCE_REASONS.INVALID_KEY, { field: 'key' });
  }
  const parameter = getParameter(rawKey);
  if (parameter === null) {
    return refusal(EVIDENCE_REASONS.KEY_UNKNOWN, { field: 'key' });
  }
  if (parameter.stage !== 'M' || parameter.initialLearningTarget !== true) {
    return refusal(EVIDENCE_REASONS.KEY_EXTENSION_STAGE, { field: 'key' });
  }
  const threshold = THRESHOLD_BY_KEY.get(rawKey);
  if (!threshold) return refusal(EVIDENCE_REASONS.KEY_UNKNOWN, { field: 'key' });
  return { ok: true, key: rawKey, threshold };
}

/* -------------------------------------------------------------------------- */
/* Episode normalization, effective count and correlation folding             */
/* -------------------------------------------------------------------------- */

function normalizeCorrelatedWith(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, refs: [], units: 0 };
  }
  let list;
  if (typeof raw === 'string') list = [raw];
  else if (Array.isArray(raw)) list = raw;
  else return refusal(EVIDENCE_REASONS.INVALID_CORRELATION, { field: 'correlatedWith' });
  if (list.length > EVIDENCE_LIMITS.maxCorrelationRefs) {
    return refusal(EVIDENCE_REASONS.CORRELATION_LIMIT, { field: 'correlatedWith' });
  }
  const seen = new Set();
  const refs = [];
  let units = 0;
  for (let index = 0; index < list.length; index += 1) {
    if (!(index in list)) {
      return refusal(EVIDENCE_REASONS.INVALID_CORRELATION, { field: 'correlatedWith' });
    }
    const value = list[index];
    if (!isBoundedId(value, EVIDENCE_LIMITS.correlationIdCodeUnits)) {
      return refusal(EVIDENCE_REASONS.INVALID_CORRELATION, { field: 'correlatedWith' });
    }
    if (!seen.has(value)) {
      seen.add(value);
      refs.push(value);
      units += value.length;
    }
  }
  refs.sort(compareCodeUnits);
  return { ok: true, refs: Object.freeze(refs), units };
}

function normalizeEpisodeRecord(row, index) {
  const inspected = inspectPlainRecord(row, EVIDENCE_REASONS);
  if (!inspected.ok) {
    return refusal(inspected.reason, { field: inspected.field ?? null, index });
  }
  const fields = inspected.fields;
  for (const name of ['opportunityId', 'occurrence', 'observedTicks']) {
    if (!fields.has(name)) {
      return refusal(EVIDENCE_REASONS.MISSING_FIELD, { field: name, index });
    }
  }
  const opportunityId = fields.get('opportunityId');
  if (!isBoundedId(opportunityId, EVIDENCE_LIMITS.opportunityIdCodeUnits)) {
    return refusal(EVIDENCE_REASONS.INVALID_IDENTITY, { field: 'opportunityId', index });
  }
  const occurrence = fields.get('occurrence');
  if (!isNonNegativeSafeInteger(occurrence)) {
    return refusal(EVIDENCE_REASONS.INVALID_OCCURRENCE, { field: 'occurrence', index });
  }
  const observedTicks = fields.get('observedTicks');
  if (!isFiniteNumber(observedTicks) || observedTicks < 0) {
    return refusal(EVIDENCE_REASONS.INVALID_EXPOSURE, { field: 'observedTicks', index });
  }
  const normalizedTicks = Object.is(observedTicks, -0) ? 0 : observedTicks;

  const correlated = normalizeCorrelatedWith(fields.get('correlatedWith'));
  if (!correlated.ok) return correlated;

  let value = null;
  if (fields.has('value') && fields.get('value') !== undefined && fields.get('value') !== null) {
    const rawValue = fields.get('value');
    if (!isFiniteNumber(rawValue)) {
      return refusal(EVIDENCE_REASONS.INVALID_VALUE, { field: 'value', index });
    }
    value = Object.is(rawValue, -0) ? 0 : rawValue;
  }

  let outcome = EPISODE_OUTCOMES.OBSERVED;
  const rawOutcome = fields.has('outcome') && fields.get('outcome') !== null
    ? fields.get('outcome')
    : undefined;
  const rawDecision = fields.has('decision') && fields.get('decision') !== null
    ? fields.get('decision')
    : undefined;
  if (rawOutcome !== undefined && rawDecision !== undefined && rawOutcome !== rawDecision) {
    return refusal(EVIDENCE_REASONS.INVALID_OUTCOME, { field: 'outcome', index });
  }
  const chosenOutcome = rawOutcome !== undefined ? rawOutcome : rawDecision;
  if (chosenOutcome !== undefined) {
    if (typeof chosenOutcome !== 'string' || !EPISODE_OUTCOME_SET.has(chosenOutcome)) {
      return refusal(EVIDENCE_REASONS.INVALID_OUTCOME, { field: 'outcome', index });
    }
    outcome = chosenOutcome;
  }

  let speedMps = null;
  if (fields.has('speedMps') && fields.get('speedMps') !== undefined && fields.get('speedMps') !== null) {
    const rawSpeed = fields.get('speedMps');
    if (!isFiniteNumber(rawSpeed) || rawSpeed < 0) {
      return refusal(EVIDENCE_REASONS.INVALID_VALUE, { field: 'speedMps', index });
    }
    speedMps = Object.is(rawSpeed, -0) ? 0 : rawSpeed;
  }

  let segmentId = null;
  if (fields.has('segmentId') && fields.get('segmentId') !== undefined && fields.get('segmentId') !== null) {
    const rawSegment = fields.get('segmentId');
    if (!isBoundedId(rawSegment, EVIDENCE_LIMITS.segmentIdCodeUnits)) {
      return refusal(EVIDENCE_REASONS.INVALID_IDENTITY, { field: 'segmentId', index });
    }
    segmentId = rawSegment;
  }

  let reactionTicks = null;
  if (fields.has('reactionTicks') && fields.get('reactionTicks') !== undefined && fields.get('reactionTicks') !== null) {
    const rawReactionTicks = fields.get('reactionTicks');
    if (!isNonNegativeSafeInteger(rawReactionTicks)) {
      return refusal(EVIDENCE_REASONS.INVALID_TICKS, { field: 'reactionTicks', index });
    }
    reactionTicks = rawReactionTicks;
  }

  let observationCount = 1;
  if (fields.has('observationCount') && fields.get('observationCount') !== undefined && fields.get('observationCount') !== null) {
    const rawCount = fields.get('observationCount');
    if (!isNonNegativeSafeInteger(rawCount)) {
      return refusal(EVIDENCE_REASONS.INVALID_FIELD, { field: 'observationCount', index });
    }
    observationCount = rawCount;
  }

  const identityUnits = opportunityId.length
    + String(occurrence).length
    + (segmentId === null ? 0 : segmentId.length)
    + correlated.units;
  if (identityUnits > EVIDENCE_LIMITS.episodeIdentityCodeUnits) {
    return refusal(EVIDENCE_REASONS.IDENTITY_LIMIT, { field: 'identity', index });
  }

  return {
    ok: true,
    episode: {
      opportunityId,
      occurrence,
      observedTicks: normalizedTicks,
      correlatedWith: correlated.refs,
      value,
      outcome,
      speedMps,
      segmentId,
      reactionTicks,
      observationCount,
      identityUnits,
    },
  };
}

function speedBandFor(speedMps) {
  if (speedMps < SPEED_BAND_EDGES.lowUpperMps) return 'LOW';
  if (speedMps < SPEED_BAND_EDGES.midUpperMps) return 'MID';
  return 'HIGH';
}

function copyEpisodeDetail(episode, representative, effectiveWeight) {
  const out = {
    opportunityId: episode.opportunityId,
    occurrence: episode.occurrence,
    segmentId: episode.segmentId,
    observedTicks: episode.observedTicks,
    correlatedWith: Object.freeze([...episode.correlatedWith]),
    value: episode.value,
    outcome: episode.outcome,
    speedMps: episode.speedMps,
    reactionTicks: episode.reactionTicks,
    observationCount: episode.observationCount,
    representative,
  };
  if (effectiveWeight !== undefined) out.effectiveWeight = effectiveWeight;
  return out;
}

/**
 * Deterministic effective episode statistics. Folds repeated observations of
 * the same `(opportunityId, occurrence)` to one episode with maximum exposure,
 * folds correlated episodes (via `correlatedWith`, transitive) onto their most
 * exposed member, weights each representative by
 * `min(1, observedTicks / minimumEpisodeTicks)`, rounds `effectiveEpisodeCount`
 * to three decimals and reports `exposureSeconds` from representative ticks
 * divided by 120. Invalid input is rejected with closed reasons. Episode detail
 * is sorted deterministically and exactly covers `distinctEpisodes`.
 */
export function computeEffectiveEpisodes(episodes, options) {
  let threshold = null;
  let optionMinimumTicks = null;
  if (options !== undefined) {
    const inspectedOptions = inspectPlainRecord(options, EVIDENCE_REASONS);
    if (!inspectedOptions.ok) {
      return refusal(inspectedOptions.reason, { field: inspectedOptions.field ?? null });
    }
    for (const name of inspectedOptions.names) {
      if (name !== 'key' && name !== 'minimumEpisodeTicks') {
        return refusal(EVIDENCE_REASONS.UNKNOWN_FIELD, { field: name });
      }
    }
    if (inspectedOptions.fields.has('key') && inspectedOptions.fields.get('key') !== undefined) {
      const keyCheck = normalizeKeyToken(inspectedOptions.fields.get('key'));
      if (!keyCheck.ok) return keyCheck;
      threshold = keyCheck.threshold;
    }
    if (inspectedOptions.fields.has('minimumEpisodeTicks')
      && inspectedOptions.fields.get('minimumEpisodeTicks') !== undefined) {
      const rawMin = inspectedOptions.fields.get('minimumEpisodeTicks');
      if (!isFiniteNumber(rawMin) || rawMin <= 0) {
        return refusal(EVIDENCE_REASONS.INVALID_OPTIONS, { field: 'minimumEpisodeTicks' });
      }
      optionMinimumTicks = rawMin;
    }
  }
  const minimumEpisodeTicks = optionMinimumTicks !== null
    ? optionMinimumTicks
    : threshold !== null
      ? threshold.minimumEpisodeTicks
      : DEFAULT_MINIMUM_EPISODE_TICKS;

  if (!Array.isArray(episodes)) {
    return refusal(EVIDENCE_REASONS.INVALID_FIELD, { field: 'episodes' });
  }
  if (episodes.length > EVIDENCE_LIMITS.maxMaxEpisodes) {
    return refusal(EVIDENCE_REASONS.EPISODE_LIMIT, {
      field: 'episodes',
      maxEpisodes: EVIDENCE_LIMITS.maxMaxEpisodes,
    });
  }

  const merged = new Map();
  for (let index = 0; index < episodes.length; index += 1) {
    if (!(index in episodes)) {
      return refusal(EVIDENCE_REASONS.INVALID_FIELD, { field: 'episodes', index });
    }
    const normalized = normalizeEpisodeRecord(episodes[index], index);
    if (!normalized.ok) return normalized;
    const episode = normalized.episode;
    const identityKey = `${episode.opportunityId}\u0000${episode.occurrence}`;
    const existing = merged.get(identityKey);
    if (!existing) {
      merged.set(identityKey, episode);
      continue;
    }
    const chosen = episode.observedTicks > existing.observedTicks ? episode : existing;
    merged.set(identityKey, {
      ...chosen,
      observationCount: existing.observationCount + episode.observationCount,
    });
  }

  const identities = [...merged.keys()].sort(compareCodeUnits);
  const parent = new Map();
  const ensure = (node) => {
    if (!parent.has(node)) parent.set(node, node);
  };
  const find = (node) => {
    ensure(node);
    let root = node;
    while (parent.get(root) !== root) root = parent.get(root);
    let current = node;
    while (parent.get(current) !== current) {
      const next = parent.get(current);
      parent.set(current, root);
      current = next;
    }
    return root;
  };
  const union = (a, b) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA === rootB) return;
    if (compareCodeUnits(rootA, rootB) <= 0) parent.set(rootB, rootA);
    else parent.set(rootA, rootB);
  };

  for (const identity of identities) {
    ensure(identity);
    const row = merged.get(identity);
    for (const ref of row.correlatedWith) union(identity, ref);
  }

  const groups = new Map();
  for (const identity of identities) {
    const root = find(identity);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(identity);
  }

  const representativeWeights = new Map();
  for (const memberIds of groups.values()) {
    let best = null;
    for (const id of memberIds) {
      const row = merged.get(id);
      if (best === null || row.observedTicks > best.observedTicks) best = row;
    }
    representativeWeights.set(
      `${best.opportunityId}\u0000${best.occurrence}`,
      Math.min(1, best.observedTicks / minimumEpisodeTicks),
    );
  }

  const representativeIds = [...representativeWeights.keys()].sort(compareCodeUnits);
  let effectiveWeightSum = 0;
  let exposureTicks = 0;
  let shortEpisodeCount = 0;
  let frameObservationCount = 0;
  const bands = new Set();
  for (const identity of identities) {
    frameObservationCount += merged.get(identity).observationCount;
  }
  for (const identity of representativeIds) {
    const row = merged.get(identity);
    const weight = representativeWeights.get(identity);
    effectiveWeightSum += weight;
    exposureTicks += row.observedTicks;
    if (row.observedTicks < minimumEpisodeTicks) shortEpisodeCount += 1;
    if (row.speedMps !== null) bands.add(speedBandFor(row.speedMps));
  }

  const representativeSet = new Set(representativeIds);
  const details = [];
  const representatives = [];
  for (const identity of identities) {
    const row = merged.get(identity);
    const isRepresentative = representativeSet.has(identity);
    details.push(copyEpisodeDetail(row, isRepresentative));
    if (isRepresentative) {
      representatives.push(copyEpisodeDetail(row, true, representativeWeights.get(identity)));
    }
  }

  return deepFreeze(success({
    effectiveEpisodeCount: roundTo(effectiveWeightSum, 3),
    effectiveWeightSum,
    distinctEpisodes: identities.length,
    representativeCount: representativeIds.length,
    collapsedCorrelatedEpisodes: identities.length - representativeIds.length,
    exposureTicks,
    exposureSeconds: roundTo(exposureTicks / EVIDENCE_TICK_HZ, 3),
    observationCount: frameObservationCount,
    frameObservationCount,
    shortEpisodeCount,
    variedSpeedBands: bands.size,
    minimumEpisodeTicks,
    episodes: details,
    representatives,
  }));
}

/* -------------------------------------------------------------------------- */
/* Evidence qualification (opportunity + window + prefix + key requirements)  */
/* -------------------------------------------------------------------------- */

const QUALIFY_ALLOWED_FIELDS = Object.freeze([
  'key', 'opportunity', 'window', 'prefix', 'observedTicks', 'correlatedWith',
  'feature', 'curveRadiusM', 'stopRequired', 'reactionTicks', 'value', 'outcome',
  'decision', 'speedMps',
]);
const QUALIFY_ALLOWED_SET = new Set(QUALIFY_ALLOWED_FIELDS);

function readPrefixUsable(rawPrefix) {
  if (typeof rawPrefix === 'boolean') {
    return rawPrefix ? { ok: true, usable: true } : refusal(EVIDENCE_REASONS.PREFIX_NOT_ELIGIBLE, { field: 'prefix' });
  }
  const inspected = inspectPlainRecord(rawPrefix, EVIDENCE_REASONS);
  if (!inspected.ok) {
    return refusal(EVIDENCE_REASONS.INVALID_PREFIX, { field: 'prefix' });
  }
  if (!inspected.fields.has('evidenceUsable')) {
    return refusal(EVIDENCE_REASONS.INVALID_PREFIX, { field: 'prefix' });
  }
  const value = inspected.fields.get('evidenceUsable');
  if (typeof value !== 'boolean') {
    return refusal(EVIDENCE_REASONS.INVALID_PREFIX, { field: 'prefix' });
  }
  if (value !== true) {
    return refusal(EVIDENCE_REASONS.PREFIX_NOT_ELIGIBLE, { field: 'prefix' });
  }
  return { ok: true, usable: true };
}

function readOpportunityIdentity(fields, reason) {
  for (const name of [
    'opportunityId', 'occurrence', 'kind', 'sessionId', 'worldEpoch',
    'vehicleId', 'incarnation', 'segmentId',
  ]) {
    if (!fields.has(name)) {
      return refusal(reason, { field: `opportunity.${name}` });
    }
  }
  const opportunityId = fields.get('opportunityId');
  if (!isBoundedId(opportunityId, EVIDENCE_LIMITS.opportunityIdCodeUnits)) {
    return refusal(EVIDENCE_REASONS.INVALID_IDENTITY, { field: 'opportunity.opportunityId' });
  }
  const occurrence = fields.get('occurrence');
  if (!isNonNegativeSafeInteger(occurrence)) {
    return refusal(EVIDENCE_REASONS.INVALID_OCCURRENCE, { field: 'opportunity.occurrence' });
  }
  const kind = fields.get('kind');
  if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(OPPORTUNITY_KINDS, kind)) {
    return refusal(EVIDENCE_REASONS.INVALID_OPPORTUNITY, { field: 'opportunity.kind' });
  }
  const sessionId = fields.get('sessionId');
  if (!isBoundedId(sessionId, EVIDENCE_LIMITS.segmentIdCodeUnits)) {
    return refusal(EVIDENCE_REASONS.INVALID_IDENTITY, { field: 'opportunity.sessionId' });
  }
  const worldEpoch = fields.get('worldEpoch');
  if (!isNonNegativeSafeInteger(worldEpoch)) {
    return refusal(EVIDENCE_REASONS.INVALID_IDENTITY, { field: 'opportunity.worldEpoch' });
  }
  const vehicleId = fields.get('vehicleId');
  if (!isBoundedId(vehicleId, EVIDENCE_LIMITS.segmentIdCodeUnits)) {
    return refusal(EVIDENCE_REASONS.INVALID_IDENTITY, { field: 'opportunity.vehicleId' });
  }
  const incarnation = fields.get('incarnation');
  if (!isNonNegativeSafeInteger(incarnation)) {
    return refusal(EVIDENCE_REASONS.INVALID_IDENTITY, { field: 'opportunity.incarnation' });
  }
  const segmentId = fields.get('segmentId');
  if (!isBoundedId(segmentId, EVIDENCE_LIMITS.segmentIdCodeUnits)) {
    return refusal(EVIDENCE_REASONS.INVALID_IDENTITY, { field: 'opportunity.segmentId' });
  }
  return {
    ok: true,
    identity: {
      opportunityId,
      occurrence,
      kind,
      sessionId,
      worldEpoch,
      vehicleId,
      incarnation,
      segmentId,
    },
  };
}

function readWindowIdentity(fields) {
  for (const name of [
    'opportunityId', 'occurrence', 'kind', 'sessionId', 'worldEpoch',
    'vehicleId', 'incarnation', 'segmentId',
  ]) {
    if (!fields.has(name)) {
      return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { field: `window.${name}` });
    }
  }
  const opportunityId = fields.get('opportunityId');
  if (!isBoundedId(opportunityId, EVIDENCE_LIMITS.opportunityIdCodeUnits)) {
    return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { field: 'window.opportunityId' });
  }
  const occurrence = fields.get('occurrence');
  if (!isNonNegativeSafeInteger(occurrence)) {
    return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { field: 'window.occurrence' });
  }
  const kind = fields.get('kind');
  if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(OPPORTUNITY_KINDS, kind)) {
    return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { field: 'window.kind' });
  }
  const sessionId = fields.get('sessionId');
  if (!isBoundedId(sessionId, EVIDENCE_LIMITS.segmentIdCodeUnits)) {
    return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { field: 'window.sessionId' });
  }
  const worldEpoch = fields.get('worldEpoch');
  if (!isNonNegativeSafeInteger(worldEpoch)) {
    return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { field: 'window.worldEpoch' });
  }
  const vehicleId = fields.get('vehicleId');
  if (!isBoundedId(vehicleId, EVIDENCE_LIMITS.segmentIdCodeUnits)) {
    return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { field: 'window.vehicleId' });
  }
  const incarnation = fields.get('incarnation');
  if (!isNonNegativeSafeInteger(incarnation)) {
    return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { field: 'window.incarnation' });
  }
  const segmentId = fields.get('segmentId');
  if (!isBoundedId(segmentId, EVIDENCE_LIMITS.segmentIdCodeUnits)) {
    return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { field: 'window.segmentId' });
  }
  return {
    ok: true,
    identity: {
      opportunityId,
      occurrence,
      kind,
      sessionId,
      worldEpoch,
      vehicleId,
      incarnation,
      segmentId,
    },
  };
}

function hasRequirement(threshold, requirement) {
  return threshold.requirements.includes(requirement);
}

/**
 * Validate and normalize one evidence entry against a resolved,
 * learning-eligible opportunity, matching free-traffic eligibility window,
 * usable artifact prefix (`prefix.evidenceUsable === true` or boolean), key
 * requirements (intentional non-capability-limited normalized feature, known
 * curve radius, STOP-not-required, observable stimulus with measured integer
 * reaction ticks) and episode facts. Rejected entries return closed reasons;
 * nothing is guessed.
 */
export function qualifyEvidenceEntry(input) {
  const inspected = inspectPlainRecord(input, EVIDENCE_REASONS);
  if (!inspected.ok) {
    return refusal(inspected.reason, { field: inspected.field ?? null });
  }
  for (const name of inspected.names) {
    if (!QUALIFY_ALLOWED_SET.has(name)) {
      return refusal(EVIDENCE_REASONS.UNKNOWN_FIELD, { field: name });
    }
  }
  const fields = inspected.fields;
  for (const name of ['key', 'opportunity', 'window', 'prefix', 'observedTicks']) {
    if (!fields.has(name)) {
      return refusal(EVIDENCE_REASONS.MISSING_FIELD, { field: name });
    }
  }
  const keyCheck = normalizeKeyToken(fields.get('key'));
  if (!keyCheck.ok) return keyCheck;
  const { key, threshold } = keyCheck;

  const opportunityInspected = inspectPlainRecord(fields.get('opportunity'), EVIDENCE_REASONS);
  if (!opportunityInspected.ok) {
    return refusal(opportunityInspected.reason, { field: 'opportunity', key });
  }
  const oppFields = opportunityInspected.fields;
  const oppIdentityResult = readOpportunityIdentity(oppFields, EVIDENCE_REASONS.INVALID_OPPORTUNITY);
  if (!oppIdentityResult.ok) return refusal(oppIdentityResult.reason, { ...oppIdentityResult, key });
  const oppIdentity = oppIdentityResult.identity;

  if (oppFields.get('state') !== 'RESOLVED') {
    return refusal(EVIDENCE_REASONS.OPPORTUNITY_NOT_RESOLVED, {
      field: 'opportunity.state',
      key,
      state: oppFields.get('state') ?? null,
    });
  }
  if (oppFields.get('learningEligible') !== true) {
    return refusal(EVIDENCE_REASONS.OPPORTUNITY_NOT_LEARNING_ELIGIBLE, {
      field: 'opportunity.learningEligible',
      key,
    });
  }
  const outcomeCheck = validateOutcomeForKind(oppIdentity.kind, oppFields.get('outcome'));
  if (!outcomeCheck.ok) {
    return refusal(outcomeCheck.reason ?? EVIDENCE_REASONS.INVALID_OUTCOME, {
      field: 'opportunity.outcome',
      key,
    });
  }

  const windowInspected = inspectPlainRecord(fields.get('window'), EVIDENCE_REASONS);
  if (!windowInspected.ok) {
    return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { field: 'window', key });
  }
  const winFields = windowInspected.fields;
  const winIdentityResult = readWindowIdentity(winFields);
  if (!winIdentityResult.ok) {
    return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { ...winIdentityResult, key });
  }
  const winIdentity = winIdentityResult.identity;
  const match = matchOpportunityWindow(oppIdentity, winIdentity);
  if (!match.ok) {
    return refusal(EVIDENCE_REASONS.IDENTITY_MISMATCH, {
      field: 'window',
      key,
      mismatched: match.fields ?? null,
    });
  }
  if (typeof winFields.get('segmentMode') !== 'string') {
    return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { field: 'window.segmentMode', key });
  }
  if (winFields.get('segmentMode') !== 'LEARNING') {
    return refusal(EVIDENCE_REASONS.SEGMENT_NOT_LEARNING, { field: 'window.segmentMode', key });
  }
  if (typeof winFields.get('learningEligible') !== 'boolean') {
    return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { field: 'window.learningEligible', key });
  }
  if (winFields.get('learningEligible') !== true) {
    return refusal(EVIDENCE_REASONS.SEGMENT_NOT_LEARNING_ELIGIBLE, {
      field: 'window.learningEligible',
      key,
    });
  }
  const windowLabel = winFields.get('label');
  const windowClass = winFields.get('class');
  if (typeof windowLabel !== 'string'
    || !Object.prototype.hasOwnProperty.call(ELIGIBILITY_LABELS, windowLabel)) {
    return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { field: 'window.label', key });
  }
  const labelSpec = ELIGIBILITY_LABELS[windowLabel];
  if (typeof windowClass !== 'string' || windowClass !== labelSpec.class) {
    return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { field: 'window.class', key });
  }
  if (labelSpec.class === 'EXCLUDED') {
    return refusal(EVIDENCE_REASONS.WINDOW_EXCLUDED, { field: 'window.label', key, label: windowLabel });
  }
  if (labelSpec.class === 'EXTERNAL_CONSTRAINT') {
    return refusal(EVIDENCE_REASONS.WINDOW_EXTERNAL_CONSTRAINT, {
      field: 'window.label',
      key,
      label: windowLabel,
    });
  }
  if (labelSpec.class !== 'ELIGIBLE' || windowLabel !== 'FREE_TRAFFIC') {
    return refusal(EVIDENCE_REASONS.WINDOW_NOT_ELIGIBLE, { field: 'window.label', key });
  }

  const prefixCheck = readPrefixUsable(fields.get('prefix'));
  if (!prefixCheck.ok) return refusal(prefixCheck.reason, { ...prefixCheck, key });

  const observedTicks = fields.get('observedTicks');
  if (!isFiniteNumber(observedTicks) || observedTicks < 0) {
    return refusal(EVIDENCE_REASONS.INVALID_EXPOSURE, { field: 'observedTicks', key });
  }
  const normalizedObservedTicks = Object.is(observedTicks, -0) ? 0 : observedTicks;

  const correlated = normalizeCorrelatedWith(fields.get('correlatedWith'));
  if (!correlated.ok) return refusal(correlated.reason, { ...correlated, key });

  let value = null;
  if (fields.has('value') && fields.get('value') !== undefined && fields.get('value') !== null) {
    const rawValue = fields.get('value');
    if (!isFiniteNumber(rawValue)) {
      return refusal(EVIDENCE_REASONS.INVALID_VALUE, { field: 'value', key });
    }
    value = Object.is(rawValue, -0) ? 0 : rawValue;
  }

  let outcome = EPISODE_OUTCOMES.OBSERVED;
  const rawOutcome = fields.has('outcome') && fields.get('outcome') !== null
    ? fields.get('outcome')
    : undefined;
  const rawDecision = fields.has('decision') && fields.get('decision') !== null
    ? fields.get('decision')
    : undefined;
  if (rawOutcome !== undefined && rawDecision !== undefined && rawOutcome !== rawDecision) {
    return refusal(EVIDENCE_REASONS.INVALID_OUTCOME, { field: 'outcome', key });
  }
  const chosenOutcome = rawOutcome !== undefined ? rawOutcome : rawDecision;
  if (chosenOutcome !== undefined) {
    if (typeof chosenOutcome !== 'string' || !EPISODE_OUTCOME_SET.has(chosenOutcome)) {
      return refusal(EVIDENCE_REASONS.INVALID_OUTCOME, { field: 'outcome', key });
    }
    outcome = chosenOutcome;
  }
  if (outcome !== EPISODE_OUTCOMES.OBSERVED && value === null) {
    return refusal(EVIDENCE_REASONS.INVALID_VALUE, { field: 'value', key });
  }

  let speedMps = null;
  if (fields.has('speedMps') && fields.get('speedMps') !== undefined && fields.get('speedMps') !== null) {
    const rawSpeed = fields.get('speedMps');
    if (!isFiniteNumber(rawSpeed) || rawSpeed < 0) {
      return refusal(EVIDENCE_REASONS.INVALID_VALUE, { field: 'speedMps', key });
    }
    speedMps = Object.is(rawSpeed, -0) ? 0 : rawSpeed;
  }

  let reactionTicks = null;
  if (fields.has('reactionTicks') && fields.get('reactionTicks') !== undefined && fields.get('reactionTicks') !== null) {
    const rawReactionTicks = fields.get('reactionTicks');
    if (!isNonNegativeSafeInteger(rawReactionTicks)) {
      return refusal(EVIDENCE_REASONS.REACTION_TICKS_INVALID, { field: 'reactionTicks', key });
    }
    reactionTicks = rawReactionTicks;
  }

  const rawFeature = fields.has('feature') && fields.get('feature') !== undefined && fields.get('feature') !== null
    ? fields.get('feature')
    : null;
  let innerFeature = null;
  let featureUsable = false;
  if (rawFeature !== null) {
    const featureInspected = inspectPlainRecord(rawFeature, EVIDENCE_REASONS);
    if (!featureInspected.ok) {
      return refusal(featureInspected.reason, { field: 'feature', key });
    }
    const outerFields = featureInspected.fields;
    const nested = outerFields.has('feature') ? outerFields.get('feature') : undefined;
    if (nested !== undefined && nested !== null
      && (typeof nested !== 'object' || Array.isArray(nested))) {
      return refusal(EVIDENCE_REASONS.INVALID_FIELD, { field: 'feature.feature', key });
    }
    innerFeature = nested !== undefined && nested !== null ? nested : rawFeature;
    const outerStatus = typeof outerFields.get('status') === 'string' ? outerFields.get('status') : null;
    const innerStatus = typeof innerFeature.status === 'string' ? innerFeature.status : null;
    const capabilityLimited = innerFeature.capabilityLimited === true
      || outerFields.get('capabilityLimited') === true
      || outerStatus === 'CAPABILITY_LIMITED'
      || innerStatus === 'CAPABILITY_LIMITED'
      || innerFeature.evidenceUse === 'LOWER_BOUND_ONLY'
      || outerFields.get('evidenceUse') === 'LOWER_BOUND_ONLY'
      || innerFeature.preferenceUsable === false
      || outerFields.get('preferenceUsable') === false;
    if (capabilityLimited) {
      return refusal(EVIDENCE_REASONS.CAPABILITY_LIMITED, { field: 'feature', key });
    }
    featureUsable = innerFeature.preferenceUsable === true
      || outerFields.get('preferenceUsable') === true
      || innerFeature.intentional === true
      || outerFields.get('intentional') === true
      || outerStatus === 'NORMALIZED'
      || innerStatus === 'NORMALIZED';
  }
  if (hasRequirement(threshold, EVIDENCE_REQUIREMENTS.INTENTIONAL_NORMALIZED_FEATURE)) {
    if (rawFeature === null) {
      return refusal(EVIDENCE_REASONS.FEATURE_REQUIRED, { field: 'feature', key });
    }
    if (!featureUsable) {
      return refusal(EVIDENCE_REASONS.NON_INTENTIONAL_FEATURE, { field: 'feature', key });
    }
  }

  if (hasRequirement(threshold, EVIDENCE_REQUIREMENTS.KNOWN_CURVE_RADIUS)) {
    let curveRadius = fields.has('curveRadiusM') ? fields.get('curveRadiusM') : undefined;
    if (curveRadius === undefined && innerFeature !== null) curveRadius = innerFeature.curveRadiusM;
    if (curveRadius === undefined || curveRadius === null) {
      return refusal(EVIDENCE_REASONS.CURVE_RADIUS_REQUIRED, { field: 'curveRadiusM', key });
    }
    if (!isFiniteNumber(curveRadius) || curveRadius <= 0) {
      return refusal(EVIDENCE_REASONS.INVALID_VALUE, { field: 'curveRadiusM', key });
    }
  }

  if (hasRequirement(threshold, EVIDENCE_REQUIREMENTS.STOP_NOT_REQUIRED)) {
    const stopRequired = fields.has('stopRequired') ? fields.get('stopRequired') : undefined;
    if (stopRequired === true) {
      return refusal(EVIDENCE_REASONS.STOP_REQUIRED_EXCLUDED, { field: 'stopRequired', key });
    }
    if (stopRequired !== false) {
      return refusal(EVIDENCE_REASONS.STOP_NOT_REQUIRED_UNKNOWN, { field: 'stopRequired', key });
    }
  }

  const needsStimulus = hasRequirement(threshold, EVIDENCE_REQUIREMENTS.OBSERVABLE_STIMULUS)
    || hasRequirement(threshold, EVIDENCE_REQUIREMENTS.MEASURED_REACTION_TICKS);
  if (needsStimulus) {
    const observability = winFields.has('observability') ? winFields.get('observability') : undefined;
    if (observability === null || typeof observability !== 'object' || Array.isArray(observability)
      || observability.observable !== true) {
      return refusal(EVIDENCE_REASONS.STIMULUS_NOT_OBSERVABLE, {
        field: 'window.observability',
        key,
      });
    }
    const reactionSample = winFields.has('reactionSample') ? winFields.get('reactionSample') : undefined;
    let sampleTicks;
    if (reactionSample !== undefined && reactionSample !== null) {
      if (typeof reactionSample !== 'object' || Array.isArray(reactionSample)) {
        return refusal(EVIDENCE_REASONS.INVALID_WINDOW, { field: 'window.reactionSample', key });
      }
      if (reactionSample.preferenceUsable !== true) {
        return refusal(EVIDENCE_REASONS.REACTION_NOT_PREFERENCE_USABLE, {
          field: 'window.reactionSample',
          key,
        });
      }
      sampleTicks = reactionSample.reactionTicks !== undefined
        ? reactionSample.reactionTicks
        : reactionSample.durationTicks;
    }
    const providedTicks = fields.has('reactionTicks')
      && fields.get('reactionTicks') !== undefined
      && fields.get('reactionTicks') !== null
      ? fields.get('reactionTicks')
      : undefined;
    if (providedTicks !== undefined && sampleTicks !== undefined && providedTicks !== sampleTicks) {
      return refusal(EVIDENCE_REASONS.REACTION_TICKS_INVALID, { field: 'reactionTicks', key });
    }
    const chosenTicks = providedTicks !== undefined ? providedTicks : sampleTicks;
    if (chosenTicks === undefined || chosenTicks === null) {
      return refusal(EVIDENCE_REASONS.REACTION_TICKS_REQUIRED, { field: 'reactionTicks', key });
    }
    if (!isNonNegativeSafeInteger(chosenTicks)) {
      return refusal(EVIDENCE_REASONS.REACTION_TICKS_INVALID, { field: 'reactionTicks', key });
    }
    reactionTicks = chosenTicks;
  }

  if (reactionTicks !== null && !isNonNegativeSafeInteger(reactionTicks)) {
    return refusal(EVIDENCE_REASONS.INVALID_TICKS, { field: 'reactionTicks', key });
  }

  const identityUnits = oppIdentity.opportunityId.length
    + String(oppIdentity.occurrence).length
    + oppIdentity.segmentId.length
    + correlated.units;
  if (identityUnits > EVIDENCE_LIMITS.episodeIdentityCodeUnits) {
    return refusal(EVIDENCE_REASONS.IDENTITY_LIMIT, { field: 'identity', key });
  }

  const entry = deepFreeze({
    key,
    opportunityId: oppIdentity.opportunityId,
    occurrence: oppIdentity.occurrence,
    segmentId: oppIdentity.segmentId,
    observedTicks: normalizedObservedTicks,
    correlatedWith: correlated.refs,
    value,
    outcome,
    speedMps,
    reactionTicks,
  });
  return Object.freeze(success({ key, entry }));
}

/* -------------------------------------------------------------------------- */
/* Contradiction/quality computation                                         */
/* -------------------------------------------------------------------------- */

function numericValues(rows) {
  const out = [];
  for (const row of rows) {
    if (row.value !== null && row.value !== undefined) out.push(row.value);
  }
  return out;
}

function minMax(values) {
  let min = values[0];
  let max = values[0];
  for (let index = 1; index < values.length; index += 1) {
    if (values[index] < min) min = values[index];
    if (values[index] > max) max = values[index];
  }
  return { min, max };
}

function computeContradiction(threshold, representatives, candidate) {
  const values = numericValues(representatives);
  const acceptedValues = [];
  const refusedValues = [];
  for (const row of representatives) {
    if (row.value === null || row.value === undefined) continue;
    if (row.outcome === EPISODE_OUTCOMES.ACCEPTED) acceptedValues.push(row.value);
    else if (row.outcome === EPISODE_OUTCOMES.REFUSED) refusedValues.push(row.value);
  }
  if (candidate && candidate.present) {
    for (const value of candidate.accepted) acceptedValues.push(value);
    for (const value of candidate.refused) refusedValues.push(value);
  }

  const candidateInterval = candidate && candidate.present ? candidate.interval : null;
  if (candidateInterval !== null && candidateInterval[0] > candidateInterval[1]) {
    return deepFreeze({
      detected: true,
      severity: CONTRADICTION_SEVERITIES.SEVERE,
      interval: Object.freeze([candidateInterval[1], candidateInterval[0]]),
      reason: CONTRADICTION_REASONS.INVERTED_ESTIMATOR_INTERVAL,
    });
  }

  let severity = CONTRADICTION_SEVERITIES.NONE;
  let reason = null;
  let interval = null;
  const parameterSpan = threshold.parameterMax - threshold.parameterMin;

  const spreadSeverity = (group) => {
    if (group.length < 2) return { severity: CONTRADICTION_SEVERITIES.NONE, reason: null };
    const { min, max } = minMax(group);
    const span = max - min;
    const fraction = parameterSpan > 0
      ? span / parameterSpan
      : span > 0
        ? 1
        : 0;
    if (fraction > threshold.severeContradictionFraction) {
      return {
        severity: CONTRADICTION_SEVERITIES.SEVERE,
        reason: CONTRADICTION_REASONS.CONTRADICTORY_EPISODE_VALUES,
      };
    }
    if (fraction > threshold.moderateContradictionFraction) {
      return {
        severity: CONTRADICTION_SEVERITIES.MODERATE,
        reason: CONTRADICTION_REASONS.DISPERSED_EPISODE_VALUES,
      };
    }
    return { severity: CONTRADICTION_SEVERITIES.NONE, reason: null };
  };

  if (acceptedValues.length > 0 && refusedValues.length > 0) {
    const maxRefused = minMax(refusedValues).max;
    const minAccepted = minMax(acceptedValues).min;
    interval = Object.freeze([maxRefused, minAccepted]);
    if (interval[0] > interval[1]) {
      severity = CONTRADICTION_SEVERITIES.SEVERE;
      reason = CONTRADICTION_REASONS.ACCEPTED_AND_REFUSED_OVERLAP;
    }
  }

  const comparisonGroups = acceptedValues.length > 0 || refusedValues.length > 0
    ? [acceptedValues, refusedValues]
    : [values];
  for (const group of comparisonGroups) {
    const spread = spreadSeverity(group);
    if (spread.severity === CONTRADICTION_SEVERITIES.SEVERE
      && severity !== CONTRADICTION_SEVERITIES.SEVERE) {
      severity = spread.severity;
      reason = spread.reason;
    } else if (spread.severity === CONTRADICTION_SEVERITIES.MODERATE
      && severity === CONTRADICTION_SEVERITIES.NONE) {
      severity = spread.severity;
      reason = spread.reason;
    }
  }

  if (interval === null) {
    if (values.length >= 2) {
      const { min, max } = minMax(values);
      interval = Object.freeze([min, max]);
    } else if (candidateInterval !== null) {
      interval = Object.freeze([candidateInterval[0], candidateInterval[1]]);
    }
  }

  return deepFreeze({
    detected: severity !== CONTRADICTION_SEVERITIES.NONE,
    severity,
    interval,
    reason,
  });
}

/* -------------------------------------------------------------------------- */
/* Confidence layer                                                           */
/* -------------------------------------------------------------------------- */

const CONFIDENCE_INPUT_FIELDS = Object.freeze(['key', 'evidence', 'episodes', 'candidate']);
const CONFIDENCE_INPUT_SET = new Set(CONFIDENCE_INPUT_FIELDS);
const CANDIDATE_FIELDS = Object.freeze([
  'key', 'status', 'value', 'interval', 'unit', 'uncertainty', 'contexts',
  'reasons', 'accepted', 'refused',
]);
const CANDIDATE_FIELD_SET = new Set(CANDIDATE_FIELDS);

function confidenceRefusal(reason, extras) {
  const out = {
    ok: false,
    reason,
    state: null,
    confidenceState: null,
    confidence: null,
    quality: 0,
    uncertainty: UNCERTAINTY_LEVELS.NONE,
    value: null,
    interval: null,
  };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return deepFreeze(out);
}

function copyBoundedStringArray(raw, field, maxLength, maxItems, reason) {
  if (!Array.isArray(raw) || raw.length > maxItems) {
    return refusal(reason, { field });
  }
  const out = [];
  for (let index = 0; index < raw.length; index += 1) {
    if (!(index in raw)) return refusal(reason, { field, index });
    const value = raw[index];
    if (!isBoundedId(value, maxLength)) return refusal(reason, { field, index });
    out.push(value);
  }
  return { ok: true, values: Object.freeze(out) };
}

function copyNumberArray(raw, field) {
  if (!Array.isArray(raw)) {
    return refusal(EVIDENCE_REASONS.INVALID_INTERVAL, { field });
  }
  if (raw.length > EVIDENCE_LIMITS.maxCandidateBounds) {
    return refusal(EVIDENCE_REASONS.CANDIDATE_LIMIT, {
      field,
      maxBounds: EVIDENCE_LIMITS.maxCandidateBounds,
    });
  }
  const out = [];
  for (let index = 0; index < raw.length; index += 1) {
    if (!(index in raw)) {
      return refusal(EVIDENCE_REASONS.INVALID_INTERVAL, { field, index });
    }
    const value = raw[index];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return refusal(EVIDENCE_REASONS.VALUE_NOT_FINITE, { field, index });
    }
    out.push(Object.is(value, -0) ? 0 : value);
  }
  return { ok: true, values: Object.freeze(out) };
}

function normalizeCandidateInput(rawCandidate, key, threshold) {
  if (rawCandidate === undefined || rawCandidate === null) {
    return {
      ok: true,
      candidate: {
        present: false,
        status: null,
        value: null,
        interval: null,
        accepted: Object.freeze([]),
        refused: Object.freeze([]),
      },
    };
  }
  const inspected = inspectPlainRecord(rawCandidate, EVIDENCE_REASONS);
  if (!inspected.ok) {
    return confidenceRefusal(inspected.reason, { field: inspected.field ? `candidate.${inspected.field}` : 'candidate' });
  }
  const fields = inspected.fields;
  for (const name of inspected.names) {
    if (!CANDIDATE_FIELD_SET.has(name)) {
      return confidenceRefusal(EVIDENCE_REASONS.UNKNOWN_FIELD, { field: `candidate.${name}` });
    }
  }
  if (fields.has('key') && fields.get('key') !== undefined && fields.get('key') !== null) {
    if (typeof fields.get('key') !== 'string') {
      return confidenceRefusal(EVIDENCE_REASONS.KEY_MISMATCH, { field: 'candidate.key' });
    }
    if (fields.get('key') !== key) {
      return confidenceRefusal(EVIDENCE_REASONS.KEY_MISMATCH, { field: 'candidate.key' });
    }
  }
  let status = 'CANDIDATE';
  if (fields.has('status') && fields.get('status') !== undefined && fields.get('status') !== null) {
    if (!isBoundedId(fields.get('status'), EVIDENCE_LIMITS.labelCodeUnits)) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_CANDIDATE, { field: 'candidate.status' });
    }
    status = fields.get('status');
  }
  if (fields.has('unit') && fields.get('unit') !== undefined && fields.get('unit') !== null) {
    if (typeof fields.get('unit') !== 'string' || fields.get('unit') !== threshold.unit) {
      return confidenceRefusal(EVIDENCE_REASONS.UNIT_MISMATCH, { field: 'candidate.unit' });
    }
  }
  if (fields.has('uncertainty') && fields.get('uncertainty') !== undefined && fields.get('uncertainty') !== null) {
    const value = fields.get('uncertainty');
    if (typeof value !== 'string' || !UNCERTAINTY_LEVEL_SET.has(value)) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_CANDIDATE, { field: 'candidate.uncertainty' });
    }
  }
  for (const name of ['contexts', 'reasons']) {
    if (fields.has(name) && fields.get(name) !== undefined && fields.get(name) !== null) {
      const copied = copyBoundedStringArray(
        fields.get(name),
        `candidate.${name}`,
        EVIDENCE_LIMITS.labelCodeUnits,
        name === 'contexts' ? EVIDENCE_LIMITS.maxContexts : EVIDENCE_LIMITS.maxCandidateReasons,
        EVIDENCE_REASONS.INVALID_CANDIDATE,
      );
      if (!copied.ok) return copied;
    }
  }

  let value = null;
  if (fields.has('value') && fields.get('value') !== undefined && fields.get('value') !== null) {
    const rawValue = fields.get('value');
    if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
      return confidenceRefusal(EVIDENCE_REASONS.VALUE_NOT_FINITE, { field: 'candidate.value' });
    }
    value = Object.is(rawValue, -0) ? 0 : rawValue;
  }

  let interval = null;
  if (fields.has('interval') && fields.get('interval') !== undefined && fields.get('interval') !== null) {
    const rawInterval = fields.get('interval');
    if (!Array.isArray(rawInterval) || rawInterval.length !== 2
      || !(0 in rawInterval) || !(1 in rawInterval)) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_INTERVAL, { field: 'candidate.interval' });
    }
    const low = rawInterval[0];
    const high = rawInterval[1];
    if (typeof low !== 'number' || typeof high !== 'number'
      || !Number.isFinite(low) || !Number.isFinite(high)) {
      return confidenceRefusal(EVIDENCE_REASONS.VALUE_NOT_FINITE, { field: 'candidate.interval' });
    }
    interval = Object.freeze([
      Object.is(low, -0) ? 0 : low,
      Object.is(high, -0) ? 0 : high,
    ]);
  }

  const acceptedResult = fields.has('accepted') && fields.get('accepted') !== undefined && fields.get('accepted') !== null
    ? copyNumberArray(fields.get('accepted'), 'candidate.accepted')
    : { ok: true, values: Object.freeze([]) };
  if (!acceptedResult.ok) return acceptedResult;
  const refusedResult = fields.has('refused') && fields.get('refused') !== undefined && fields.get('refused') !== null
    ? copyNumberArray(fields.get('refused'), 'candidate.refused')
    : { ok: true, values: Object.freeze([]) };
  if (!refusedResult.ok) return refusedResult;

  return {
    ok: true,
    candidate: {
      present: true,
      status,
      value,
      interval,
      accepted: acceptedResult.values,
      refused: refusedResult.values,
    },
  };
}

function normalizeEvidenceInput(rawEvidence, key) {
  if (rawEvidence === undefined || rawEvidence === null) {
    return {
      ok: true,
      evidence: {
        present: false,
        state: null,
        declaredDistinct: undefined,
        effectiveEpisodeCount: undefined,
        exposureTicks: undefined,
        exposureSeconds: undefined,
        representativeCount: undefined,
        observationCount: undefined,
        sampleCount: undefined,
        episodes: undefined,
        reasons: Object.freeze([]),
        reason: null,
        noEstimate: null,
        contexts: Object.freeze([]),
        sourceSegments: Object.freeze([]),
      },
    };
  }
  const inspected = inspectPlainRecord(rawEvidence, EVIDENCE_REASONS);
  if (!inspected.ok) {
    return confidenceRefusal(inspected.reason, { field: 'evidence' });
  }
  const fields = inspected.fields;
  if (!fields.has('key') || typeof fields.get('key') !== 'string') {
    return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'evidence.key' });
  }
  if (fields.get('key') !== key) {
    return confidenceRefusal(EVIDENCE_REASONS.KEY_MISMATCH, { field: 'evidence.key' });
  }
  const rawState = fields.has('state')
    ? fields.get('state')
    : fields.has('status')
      ? fields.get('status')
      : undefined;
  if (typeof rawState !== 'string' || !EVIDENCE_STATE_SET.has(rawState)) {
    return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'evidence.state' });
  }

  let declaredDistinct;
  if (fields.has('distinctEpisodes') && fields.get('distinctEpisodes') !== undefined
    && fields.get('distinctEpisodes') !== null) {
    if (!isNonNegativeSafeInteger(fields.get('distinctEpisodes'))) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'evidence.distinctEpisodes' });
    }
    declaredDistinct = fields.get('distinctEpisodes');
  }
  if (fields.has('distinctEpisodeCount') && fields.get('distinctEpisodeCount') !== undefined
    && fields.get('distinctEpisodeCount') !== null) {
    if (!isNonNegativeSafeInteger(fields.get('distinctEpisodeCount'))) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'evidence.distinctEpisodeCount' });
    }
    if (declaredDistinct !== undefined && declaredDistinct !== fields.get('distinctEpisodeCount')) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'evidence.distinctEpisodes' });
    }
    if (declaredDistinct === undefined) declaredDistinct = fields.get('distinctEpisodeCount');
  }

  let effectiveEpisodeCount;
  if (fields.has('effectiveEpisodeCount') && fields.get('effectiveEpisodeCount') !== undefined
    && fields.get('effectiveEpisodeCount') !== null) {
    const value = fields.get('effectiveEpisodeCount');
    if (!isFiniteNumber(value) || value < 0) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'evidence.effectiveEpisodeCount' });
    }
    effectiveEpisodeCount = Object.is(value, -0) ? 0 : value;
  }

  let exposureTicks;
  if (fields.has('exposureTicks') && fields.get('exposureTicks') !== undefined
    && fields.get('exposureTicks') !== null) {
    const value = fields.get('exposureTicks');
    if (!isFiniteNumber(value) || value < 0) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_EXPOSURE, { field: 'evidence.exposureTicks' });
    }
    exposureTicks = Object.is(value, -0) ? 0 : value;
  }

  let exposureSeconds;
  if (fields.has('exposureSeconds') && fields.get('exposureSeconds') !== undefined
    && fields.get('exposureSeconds') !== null) {
    const value = fields.get('exposureSeconds');
    if (!isFiniteNumber(value) || value < 0) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_EXPOSURE, { field: 'evidence.exposureSeconds' });
    }
    exposureSeconds = Object.is(value, -0) ? 0 : value;
  }

  let representativeCount;
  if (fields.has('representativeCount') && fields.get('representativeCount') !== undefined
    && fields.get('representativeCount') !== null) {
    if (!isNonNegativeSafeInteger(fields.get('representativeCount'))) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'evidence.representativeCount' });
    }
    representativeCount = fields.get('representativeCount');
  }

  let observationCount;
  if (fields.has('observationCount') && fields.get('observationCount') !== undefined
    && fields.get('observationCount') !== null) {
    if (!isNonNegativeSafeInteger(fields.get('observationCount'))) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'evidence.observationCount' });
    }
    observationCount = fields.get('observationCount');
  }
  let sampleCount;
  if (fields.has('sampleCount') && fields.get('sampleCount') !== undefined
    && fields.get('sampleCount') !== null) {
    if (!isNonNegativeSafeInteger(fields.get('sampleCount'))) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'evidence.sampleCount' });
    }
    sampleCount = fields.get('sampleCount');
  }

  let episodes;
  if (fields.has('episodes') && fields.get('episodes') !== undefined && fields.get('episodes') !== null) {
    if (!Array.isArray(fields.get('episodes'))) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'evidence.episodes' });
    }
    episodes = fields.get('episodes');
  }

  let reasons = Object.freeze([]);
  if (fields.has('reasons') && fields.get('reasons') !== undefined && fields.get('reasons') !== null) {
    const rawReasons = fields.get('reasons');
    if (!Array.isArray(rawReasons) || rawReasons.length > EVIDENCE_LIMITS.maxCandidateReasons) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'evidence.reasons' });
    }
    const list = [];
    for (let index = 0; index < rawReasons.length; index += 1) {
      if (!(index in rawReasons)) {
        return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'evidence.reasons', index });
      }
      const value = rawReasons[index];
      if (typeof value !== 'string' || !EVIDENCE_REASON_SET.has(value)) {
        return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'evidence.reasons', index });
      }
      list.push(value);
    }
    reasons = Object.freeze(list);
  }

  let reason = null;
  if (fields.has('reason') && fields.get('reason') !== undefined && fields.get('reason') !== null) {
    if (typeof fields.get('reason') !== 'string' || !EVIDENCE_REASON_SET.has(fields.get('reason'))) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'evidence.reason' });
    }
    reason = fields.get('reason');
  }
  let noEstimate = null;
  if (fields.has('noEstimate') && fields.get('noEstimate') !== undefined && fields.get('noEstimate') !== null) {
    if (typeof fields.get('noEstimate') !== 'string' || !EVIDENCE_REASON_SET.has(fields.get('noEstimate'))) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'evidence.noEstimate' });
    }
    noEstimate = fields.get('noEstimate');
  }

  let contexts = Object.freeze([]);
  if (fields.has('contexts') && fields.get('contexts') !== undefined && fields.get('contexts') !== null) {
    const copied = copyBoundedStringArray(
      fields.get('contexts'),
      'evidence.contexts',
      EVIDENCE_LIMITS.labelCodeUnits,
      EVIDENCE_LIMITS.maxContexts,
      EVIDENCE_REASONS.INVALID_EVIDENCE,
    );
    if (!copied.ok) return copied;
    contexts = copied.values;
  }
  let sourceSegments = Object.freeze([]);
  if (fields.has('sourceSegments') && fields.get('sourceSegments') !== undefined
    && fields.get('sourceSegments') !== null) {
    const copied = copyBoundedStringArray(
      fields.get('sourceSegments'),
      'evidence.sourceSegments',
      EVIDENCE_LIMITS.segmentIdCodeUnits,
      EVIDENCE_LIMITS.maxSourceSegments,
      EVIDENCE_REASONS.INVALID_EVIDENCE,
    );
    if (!copied.ok) return copied;
    sourceSegments = copied.values;
  }

  return {
    ok: true,
    evidence: {
      present: true,
      state: rawState,
      declaredDistinct,
      effectiveEpisodeCount,
      exposureTicks,
      exposureSeconds,
      representativeCount,
      observationCount,
      sampleCount,
      episodes,
      reasons,
      reason,
      noEstimate,
      contexts,
      sourceSegments,
    },
  };
}

function summarizeSufficiency(summary, threshold) {
  const effectiveBelow = summary.effectiveEpisodeCount < threshold.minEpisodes;
  const exposureBelow = threshold.minExposureTicks !== null
    && summary.exposureTicks < threshold.minExposureTicks;
  const variedBad = threshold.requiresVariedSpeeds === true && summary.variedSpeedBands < 2;
  const reasons = [];
  if (effectiveBelow || exposureBelow) {
    if (summary.shortEpisodeCount > 0) {
      reasons.push(EVIDENCE_REASONS.SHORT_INTERVAL_BELOW_MINIMUM_EXPOSURE);
    } else if (summary.collapsedCorrelatedEpisodes > 0) {
      reasons.push(EVIDENCE_REASONS.CORRELATED_EPISODES_REDUCED_EFFECTIVE_COUNT);
    } else {
      reasons.push(EVIDENCE_REASONS.INSUFFICIENT_EFFECTIVE_EPISODES);
    }
    if (exposureBelow) reasons.push(EVIDENCE_REASONS.BELOW_MIN_EXPOSURE);
  }
  if (variedBad) reasons.push(EVIDENCE_REASONS.VARIED_SPEEDS_REQUIRED);
  const sufficient = summary.distinctEpisodes > 0
    && !effectiveBelow
    && !exposureBelow
    && !variedBad;
  return {
    sufficient,
    effectiveBelow,
    exposureBelow,
    variedBad,
    reasons: Object.freeze(reasons),
  };
}

function deriveSourceSegments(episodes) {
  if (!Array.isArray(episodes)) return Object.freeze([]);
  const set = new Set();
  for (const episode of episodes) {
    if (episode && typeof episode.segmentId === 'string' && episode.segmentId.length > 0) {
      set.add(episode.segmentId);
    }
  }
  const list = [...set].sort(compareCodeUnits).slice(0, EVIDENCE_LIMITS.maxSourceSegments);
  return Object.freeze(list);
}

/**
 * Evaluate an estimator candidate against an evidence read model (and episode
 * detail when not embedded in `evidence.episodes`). Accepts `{ key, evidence,
 * episodes?, candidate? }`; `evidence` may be null for no read-model evidence.
 * Returns a frozen assessment with closed confidence state
 * UNOBSERVED/WEAK/ZERO/OBSERVED, quality-derived confidence level
 * HIGH/MODERATE/LOW/NONE, uncertainty, explicit contradiction and effective
 * count. Invalid numeric/occurrence/exposure input and non-finite values are
 * rejected with closed reasons; nothing is guessed, published or mutated.
 */
export function evaluateEvidenceConfidence(input) {
  const inspectedInput = inspectPlainRecord(input, EVIDENCE_REASONS);
  if (!inspectedInput.ok) {
    return confidenceRefusal(inspectedInput.reason, { field: inspectedInput.field ?? null });
  }
  for (const name of inspectedInput.names) {
    if (!CONFIDENCE_INPUT_SET.has(name)) {
      return confidenceRefusal(EVIDENCE_REASONS.UNKNOWN_FIELD, { field: name });
    }
  }
  const inputFields = inspectedInput.fields;

  const rawCandidate = inputFields.has('candidate') ? inputFields.get('candidate') : undefined;
  const rawEvidence = inputFields.has('evidence') ? inputFields.get('evidence') : undefined;

  let candidateKey;
  let candidatePlain = false;
  if (rawCandidate !== undefined && rawCandidate !== null) {
    const candidateInspect = inspectPlainRecord(rawCandidate, EVIDENCE_REASONS);
    if (!candidateInspect.ok) {
      return confidenceRefusal(candidateInspect.reason, { field: 'candidate' });
    }
    candidatePlain = true;
    if (candidateInspect.fields.has('key') && typeof candidateInspect.fields.get('key') === 'string') {
      candidateKey = candidateInspect.fields.get('key');
    }
  }
  let evidenceKey;
  let evidencePlain = false;
  if (rawEvidence !== undefined && rawEvidence !== null) {
    const evidenceInspect = inspectPlainRecord(rawEvidence, EVIDENCE_REASONS);
    if (!evidenceInspect.ok) {
      return confidenceRefusal(evidenceInspect.reason, { field: 'evidence' });
    }
    evidencePlain = true;
    if (evidenceInspect.fields.has('key') && typeof evidenceInspect.fields.get('key') === 'string') {
      evidenceKey = evidenceInspect.fields.get('key');
    }
  }

  let rawKey;
  if (inputFields.has('key') && inputFields.get('key') !== undefined) rawKey = inputFields.get('key');
  else if (candidateKey !== undefined) rawKey = candidateKey;
  else if (evidenceKey !== undefined) rawKey = evidenceKey;
  if (rawKey === undefined) {
    return confidenceRefusal(EVIDENCE_REASONS.MISSING_FIELD, { field: 'key' });
  }
  const keyCheck = normalizeKeyToken(rawKey);
  if (!keyCheck.ok) return confidenceRefusal(keyCheck.reason, { field: 'key' });
  const { key, threshold } = keyCheck;
  if (candidatePlain && candidateKey !== undefined && candidateKey !== key) {
    return confidenceRefusal(EVIDENCE_REASONS.KEY_MISMATCH, { field: 'candidate.key' });
  }
  if (evidencePlain && evidenceKey !== undefined && evidenceKey !== key) {
    return confidenceRefusal(EVIDENCE_REASONS.KEY_MISMATCH, { field: 'evidence.key' });
  }

  const candidateResult = normalizeCandidateInput(rawCandidate, key, threshold);
  if (!candidateResult.ok) return candidateResult;
  const candidate = candidateResult.candidate;

  const evidenceResult = normalizeEvidenceInput(rawEvidence, key);
  if (!evidenceResult.ok) return evidenceResult;
  const evidence = evidenceResult.evidence;

  let rawEpisodes;
  if (inputFields.has('episodes') && inputFields.get('episodes') !== undefined
    && inputFields.get('episodes') !== null) {
    if (!Array.isArray(inputFields.get('episodes'))) {
      return confidenceRefusal(EVIDENCE_REASONS.INVALID_EVIDENCE, { field: 'episodes' });
    }
    rawEpisodes = inputFields.get('episodes');
  } else if (evidence.episodes !== undefined) {
    rawEpisodes = evidence.episodes;
  }

  let summary;
  if (rawEpisodes !== undefined) {
    const computed = computeEffectiveEpisodes(rawEpisodes, { key });
    if (!computed.ok) {
      return confidenceRefusal(computed.reason, {
        field: computed.field ?? null,
        index: computed.index ?? null,
        key,
      });
    }
    summary = computed;
  } else {
    const computedEmpty = computeEffectiveEpisodes([], { key });
    if (!computedEmpty.ok) return confidenceRefusal(computedEmpty.reason, { key });
    summary = computedEmpty;
  }
  const detailProvided = rawEpisodes !== undefined;

  let evidenceSufficient = false;
  let evidenceUnobserved = false;
  let weakReason = null;
  const evidenceReasons = [];

  if (summary.distinctEpisodes === 0) {
    const declared = evidence.present ? evidence.declaredDistinct : undefined;
    if (evidence.present && declared !== undefined && declared > 0) {
      weakReason = EVIDENCE_REASONS.MISSING_EPISODE_EXPOSURE;
      evidenceReasons.push(weakReason);
    } else if (!detailProvided && evidence.present
      && (evidence.state === EVIDENCE_STATES.READY || evidence.state === EVIDENCE_STATES.INSUFFICIENT)) {
      weakReason = EVIDENCE_REASONS.MISSING_EPISODE_EXPOSURE;
      evidenceReasons.push(weakReason);
    } else if (!detailProvided && evidence.present && declared !== undefined && declared > 0) {
      weakReason = EVIDENCE_REASONS.MISSING_EPISODE_EXPOSURE;
      evidenceReasons.push(weakReason);
    } else {
      evidenceUnobserved = true;
      const reason = evidence.present
        ? (evidence.reason ?? evidence.noEstimate ?? EVIDENCE_REASONS.NO_QUALIFYING_EVIDENCE)
        : EVIDENCE_REASONS.NO_QUALIFYING_EVIDENCE;
      evidenceReasons.push(reason);
    }
  } else if (!evidence.present) {
    weakReason = EVIDENCE_REASONS.MISSING_EVIDENCE_READ_MODEL;
    evidenceReasons.push(weakReason);
  } else {
    let mismatchReason = null;
    if (evidence.declaredDistinct === undefined
      || evidence.declaredDistinct !== summary.distinctEpisodes) {
      mismatchReason = EVIDENCE_REASONS.EPISODE_DETAIL_MISMATCH;
    } else if (evidence.effectiveEpisodeCount !== undefined
      && evidence.effectiveEpisodeCount !== summary.effectiveEpisodeCount) {
      mismatchReason = EVIDENCE_REASONS.EPISODE_DETAIL_MISMATCH;
    } else if (evidence.exposureTicks !== undefined
      && Math.abs(evidence.exposureTicks - summary.exposureTicks) > 1e-9) {
      mismatchReason = EVIDENCE_REASONS.EPISODE_DETAIL_MISMATCH;
    } else if (evidence.exposureSeconds !== undefined
      && Math.abs(evidence.exposureSeconds - summary.exposureSeconds) > 0.0005) {
      mismatchReason = EVIDENCE_REASONS.EPISODE_DETAIL_MISMATCH;
    } else if (evidence.representativeCount !== undefined
      && evidence.representativeCount !== summary.representativeCount) {
      mismatchReason = EVIDENCE_REASONS.EPISODE_DETAIL_MISMATCH;
    }
    if (mismatchReason !== null) {
      weakReason = mismatchReason;
      evidenceReasons.push(mismatchReason);
    } else if (evidence.state === EVIDENCE_STATES.READY) {
      const suff = summarizeSufficiency(summary, threshold);
      if (suff.sufficient) {
        evidenceSufficient = true;
      } else {
        weakReason = suff.reasons[0] ?? EVIDENCE_REASONS.INSUFFICIENT_DISTINCT_EPISODES_OR_VARIATION;
        for (const reason of suff.reasons) pushUnique(evidenceReasons, reason);
        pushUnique(evidenceReasons, weakReason);
      }
    } else if (evidence.state === EVIDENCE_STATES.INSUFFICIENT) {
      const suff = summarizeSufficiency(summary, threshold);
      const computedReasons = suff.reasons.length > 0
        ? suff.reasons
        : Object.freeze([EVIDENCE_REASONS.INSUFFICIENT_DISTINCT_EPISODES_OR_VARIATION]);
      const sourceReasons = evidence.reasons.length > 0 ? evidence.reasons : computedReasons;
      for (const reason of sourceReasons) pushUnique(evidenceReasons, reason);
      weakReason = evidence.reason ?? evidenceReasons[0] ?? computedReasons[0];
      pushUnique(evidenceReasons, weakReason);
    } else {
      const mismatch = EVIDENCE_REASONS.EPISODE_DETAIL_MISMATCH;
      weakReason = mismatch;
      evidenceReasons.push(mismatch);
    }
  }

  const representatives = summary.representatives;
  const contradiction = computeContradiction(threshold, representatives, candidate);

  let state;
  let primaryReason = null;
  const reasons = [];
  const addReason = (reason) => {
    if (typeof reason === 'string' && reason.length > 0 && !reasons.includes(reason)) {
      reasons.push(reason);
    }
  };

  if (evidenceUnobserved) {
    state = CONFIDENCE_STATES.UNOBSERVED;
    primaryReason = evidenceReasons[0] ?? EVIDENCE_REASONS.NO_QUALIFYING_EVIDENCE;
  } else if (!evidenceSufficient) {
    state = CONFIDENCE_STATES.WEAK;
    for (const reason of evidenceReasons) addReason(reason);
    primaryReason = weakReason ?? evidenceReasons[0]
      ?? EVIDENCE_REASONS.INSUFFICIENT_DISTINCT_EPISODES_OR_VARIATION;
  } else if (contradiction.severity === CONTRADICTION_SEVERITIES.SEVERE) {
    state = CONFIDENCE_STATES.WEAK;
    primaryReason = contradiction.reason ?? EVIDENCE_REASONS.CONTRADICTORY_EVIDENCE;
  } else if (!candidate.present) {
    state = CONFIDENCE_STATES.WEAK;
    primaryReason = EVIDENCE_REASONS.NO_ESTIMATOR_CANDIDATE;
  } else if (candidate.status !== 'CANDIDATE') {
    state = CONFIDENCE_STATES.WEAK;
    primaryReason = EVIDENCE_REASONS.ESTIMATOR_NOT_READY;
  } else if (candidate.value === 0) {
    state = CONFIDENCE_STATES.ZERO;
    primaryReason = null;
  } else if (candidate.value !== null) {
    state = CONFIDENCE_STATES.OBSERVED;
    primaryReason = null;
  } else if (candidate.interval !== null && candidate.interval[0] <= candidate.interval[1]) {
    state = CONFIDENCE_STATES.OBSERVED;
    primaryReason = null;
  } else {
    state = CONFIDENCE_STATES.WEAK;
    primaryReason = EVIDENCE_REASONS.NO_OBSERVED_VALUE;
  }
  if (primaryReason !== null) addReason(primaryReason);
  if (contradiction.detected) addReason(contradiction.reason);

  const countRatio = Math.min(
    1,
    summary.effectiveEpisodeCount / Math.max(1, threshold.minEpisodes),
  );
  const penalty = contradiction.severity === CONTRADICTION_SEVERITIES.SEVERE
    ? 0
    : contradiction.severity === CONTRADICTION_SEVERITIES.MODERATE
      ? CONTRADICTION_THRESHOLDS.moderateQualityPenalty
      : 1;
  const quality = state === CONFIDENCE_STATES.OBSERVED || state === CONFIDENCE_STATES.ZERO
    ? roundTo(countRatio * penalty, 3)
    : 0;
  const confidence = quality >= QUALITY_THRESHOLDS.high
    ? QUALITY_LEVELS.HIGH
    : quality >= QUALITY_THRESHOLDS.moderate
      ? QUALITY_LEVELS.MODERATE
      : quality > 0
        ? QUALITY_LEVELS.LOW
        : QUALITY_LEVELS.NONE;
  const uncertainty = state === CONFIDENCE_STATES.UNOBSERVED
    ? UNCERTAINTY_LEVELS.NONE
    : state === CONFIDENCE_STATES.WEAK || contradiction.severity === CONTRADICTION_SEVERITIES.MODERATE
      ? UNCERTAINTY_LEVELS.HIGH
      : summary.effectiveEpisodeCount >= threshold.minEpisodes * 2
        ? UNCERTAINTY_LEVELS.LOW
        : UNCERTAINTY_LEVELS.MODERATE;

  let value = null;
  if ((state === CONFIDENCE_STATES.OBSERVED || state === CONFIDENCE_STATES.ZERO) && candidate.present) {
    value = candidate.value;
  }
  let interval = contradiction.interval;
  if (interval === null && candidate.present && candidate.interval !== null) {
    interval = candidate.interval;
  }

  const evidenceStateOut = evidence.present
    ? evidence.state
    : summary.distinctEpisodes > 0
      ? EVIDENCE_STATES.INSUFFICIENT
      : EVIDENCE_STATES.NO_EVIDENCE;
  const sufficiency = evidenceUnobserved
    ? 'UNOBSERVED'
    : evidenceSufficient
      ? 'SUFFICIENT'
      : 'WEAK';
  const contexts = evidence.present ? evidence.contexts : Object.freeze([]);
  const sourceSegments = evidence.present && evidence.sourceSegments.length > 0
    ? evidence.sourceSegments
    : deriveSourceSegments(summary.episodes);
  const observationCount = summary.frameObservationCount;
  const sampleCount = evidence.present && evidence.sampleCount !== undefined ? evidence.sampleCount : 0;

  const assessment = {
    ok: true,
    reason: primaryReason,
    version: EVIDENCE_VERSION,
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    units: EVIDENCE_UNITS,
    tickHz: EVIDENCE_TICK_HZ,
    key,
    state,
    confidenceState: state,
    confidence,
    quality,
    uncertainty,
    evidenceState: evidenceStateOut,
    sufficiency,
    value,
    zeroObserved: state === CONFIDENCE_STATES.ZERO,
    interval,
    contradiction,
    effectiveEpisodeCount: summary.effectiveEpisodeCount,
    distinctEpisodes: summary.distinctEpisodes,
    distinctEpisodeCount: summary.distinctEpisodes,
    representativeCount: summary.representativeCount,
    collapsedCorrelatedEpisodes: summary.collapsedCorrelatedEpisodes,
    exposureTicks: summary.exposureTicks,
    exposureSeconds: summary.exposureSeconds,
    observationCount,
    frameObservationCount: summary.frameObservationCount,
    sampleCount,
    shortEpisodeCount: summary.shortEpisodeCount,
    variedSpeedBands: summary.variedSpeedBands,
    requiresVariedSpeeds: threshold.requiresVariedSpeeds,
    requiredEffectiveEpisodes: threshold.minEpisodes,
    minimumEpisodeTicks: threshold.minimumEpisodeTicks,
    threshold,
    contexts,
    sourceSegments,
    reasons: Object.freeze(reasons),
    unchanged: true,
    published: false,
  };
  return deepFreeze(assessment);
}

/* -------------------------------------------------------------------------- */
/* Bounded evidence ledger                                                    */
/* -------------------------------------------------------------------------- */

function normalizeLedgerOptions(options) {
  let maxEpisodes = EVIDENCE_LIMITS.defaultMaxEpisodes;
  if (options !== undefined) {
    const inspected = inspectPlainRecord(options, EVIDENCE_REASONS);
    if (!inspected.ok) {
      throw makeConfigError(
        'evidence ledger options must be a plain object',
        EVIDENCE_REASONS.INVALID_OPTIONS,
        TypeError,
      );
    }
    for (const name of inspected.names) {
      if (name !== 'maxEpisodes') {
        throw makeConfigError(
          `unknown evidence ledger option "${name}"`,
          EVIDENCE_REASONS.UNKNOWN_FIELD,
          TypeError,
        );
      }
    }
    if (inspected.fields.has('maxEpisodes')) {
      maxEpisodes = inspected.fields.get('maxEpisodes');
      if (!Number.isSafeInteger(maxEpisodes)
        || maxEpisodes < EVIDENCE_LIMITS.minMaxEpisodes
        || maxEpisodes > EVIDENCE_LIMITS.maxMaxEpisodes) {
        throw makeConfigError(
          `maxEpisodes must be an integer in ${EVIDENCE_LIMITS.minMaxEpisodes}..${EVIDENCE_LIMITS.maxMaxEpisodes}`,
          EVIDENCE_REASONS.INVALID_OPTIONS,
          RangeError,
        );
      }
    }
  }
  return Object.freeze({ maxEpisodes });
}

function copyStoredEpisode(record) {
  return deepFreeze({
    opportunityId: record.opportunityId,
    occurrence: record.occurrence,
    segmentId: record.segmentId,
    observedTicks: record.observedTicks,
    correlatedWith: Object.freeze([...record.correlatedWith]),
    value: record.value,
    outcome: record.outcome,
    speedMps: record.speedMps,
    reactionTicks: record.reactionTicks,
    observationCount: record.observationCount,
  });
}

function episodeIdentityOf(record) {
  return `${record.opportunityId}\u0000${record.occurrence}`;
}

/**
 * Create the bounded deterministic per-key evidence ledger. Options accept
 * only `maxEpisodes` (default 4096, integer 32..4096); malformed configuration
 * throws TypeError/RangeError. `record(input)` qualifies one observation via
 * `qualifyEvidenceEntry`, folds repeated observations of the same
 * `(opportunityId, occurrence)` into one episode keeping maximum exposure and
 * refuses over-capacity admission with `EPISODE_LIMIT` instead of silently
 * dropping evidence. `getKeyEvidence(key)`, `readModel()` and
 * `evaluateConfidence(key, candidate)` return deeply frozen bounded read data;
 * the ledger never creates jobs, profiles or versions and never publishes.
 */
export function createEvidenceLedger(options) {
  const config = normalizeLedgerOptions(options);
  const ceilingBytes = config.maxEpisodes * EVIDENCE_LIMITS.derivedEpisodeCeilingBytes;

  function freshState() {
    return {
      episodesByKey: new Map(),
      totalEpisodes: 0,
      retainedIdentityUnits: 0,
      keyRefusals: new Map(),
      counters: {
        attemptsTotal: 0,
        episodesCreated: 0,
        episodesUpdated: 0,
        refusedTotal: 0,
        refusedByReason: zeroReasonMap(),
      },
      lastRefusal: null,
      disposed: false,
    };
  }

  let state = freshState();

  function copyCounters() {
    return deepFreeze({
      attemptsTotal: state.counters.attemptsTotal,
      episodesCreated: state.counters.episodesCreated,
      episodesUpdated: state.counters.episodesUpdated,
      refusedTotal: state.counters.refusedTotal,
      refusedByReason: copyReasonMap(state.counters.refusedByReason),
    });
  }

  function memorySnapshot() {
    const live = !state.disposed;
    const retained = live ? state.totalEpisodes : 0;
    const identityUnits = live ? state.retainedIdentityUnits : 0;
    const identityBytes = identityUnits * 2;
    const retainedDenseBytes = retained * EVIDENCE_LIMITS.denseEpisodeBytes;
    const estimatedBytes = retainedDenseBytes + identityBytes;
    return deepFreeze({
      denseEpisodeBytes: EVIDENCE_LIMITS.denseEpisodeBytes,
      derivedEpisodeCeilingBytes: EVIDENCE_LIMITS.derivedEpisodeCeilingBytes,
      retained,
      retainedDenseBytes,
      identityCodeUnits: identityUnits,
      identityBytes,
      estimatedBytes,
      ceilingBytes,
      budgetBytes: EVIDENCE_LIMITS.budgetBytes,
      withinBudget: ceilingBytes <= EVIDENCE_LIMITS.budgetBytes,
      maxEpisodes: config.maxEpisodes,
    });
  }

  function limitsSnapshot() {
    return deepFreeze({
      maxEpisodes: config.maxEpisodes,
      maxKeys: EVIDENCE_LIMITS.maxKeys,
      opportunityIdCodeUnits: EVIDENCE_LIMITS.opportunityIdCodeUnits,
      segmentIdCodeUnits: EVIDENCE_LIMITS.segmentIdCodeUnits,
      correlationIdCodeUnits: EVIDENCE_LIMITS.correlationIdCodeUnits,
      maxCorrelationRefs: EVIDENCE_LIMITS.maxCorrelationRefs,
      episodeIdentityCodeUnits: EVIDENCE_LIMITS.episodeIdentityCodeUnits,
      denseEpisodeBytes: EVIDENCE_LIMITS.denseEpisodeBytes,
      derivedEpisodeCeilingBytes: EVIDENCE_LIMITS.derivedEpisodeCeilingBytes,
      defaultCeilingBytes: EVIDENCE_LIMITS.defaultCeilingBytes,
      maxCeilingBytes: EVIDENCE_LIMITS.maxCeilingBytes,
      ceilingBytes,
      budgetBytes: EVIDENCE_LIMITS.budgetBytes,
      withinBudget: ceilingBytes <= EVIDENCE_LIMITS.budgetBytes,
      maxContexts: EVIDENCE_LIMITS.maxContexts,
      maxCandidateReasons: EVIDENCE_LIMITS.maxCandidateReasons,
      maxSourceSegments: EVIDENCE_LIMITS.maxSourceSegments,
      maxCandidateBounds: EVIDENCE_LIMITS.maxCandidateBounds,
    });
  }

  function recordRefusal(result, inputKey) {
    state.counters.refusedTotal += 1;
    if (Object.prototype.hasOwnProperty.call(state.counters.refusedByReason, result.reason)) {
      state.counters.refusedByReason[result.reason] += 1;
    }
    state.lastRefusal = deepFreeze({
      reason: result.reason,
      field: result.field ?? null,
      index: result.index ?? null,
    });
    if (typeof inputKey === 'string' && THRESHOLD_BY_KEY.has(inputKey)) {
      const entry = state.keyRefusals.get(inputKey) ?? { refusedTotal: 0, lastReason: null };
      entry.refusedTotal += 1;
      entry.lastReason = result.reason;
      state.keyRefusals.set(inputKey, entry);
    }
  }

  function buildKeyEvidence(key, threshold) {
    const episodesMap = state.disposed ? null : state.episodesByKey.get(key);
    const stored = episodesMap ? [...episodesMap.values()] : [];
    stored.sort((a, b) => {
      const byId = compareCodeUnits(a.opportunityId, b.opportunityId);
      if (byId !== 0) return byId;
      return a.occurrence - b.occurrence;
    });
    const rows = stored.map((record) => ({
      opportunityId: record.opportunityId,
      occurrence: record.occurrence,
      observedTicks: record.observedTicks,
      correlatedWith: record.correlatedWith,
      value: record.value,
      outcome: record.outcome,
      speedMps: record.speedMps,
      segmentId: record.segmentId,
      reactionTicks: record.reactionTicks,
      observationCount: record.observationCount,
    }));
    const computed = computeEffectiveEpisodes(rows, { key });
    if (!computed.ok) {
      throw new Error(`evidence ledger invariant failed for ${key}: ${computed.reason}`);
    }

    let evidenceState;
    let reason = null;
    let reasons = [];
    if (computed.distinctEpisodes === 0) {
      const refusalEntry = state.disposed ? null : state.keyRefusals.get(key);
      evidenceState = refusalEntry && refusalEntry.refusedTotal > 0
        ? EVIDENCE_STATES.EXCLUDED
        : EVIDENCE_STATES.NO_EVIDENCE;
      reason = EVIDENCE_REASONS.NO_QUALIFYING_EVIDENCE;
      reasons = [reason];
    } else {
      const suff = summarizeSufficiency(computed, threshold);
      if (suff.sufficient) {
        evidenceState = EVIDENCE_STATES.READY;
        reason = null;
        reasons = [];
      } else {
        evidenceState = EVIDENCE_STATES.INSUFFICIENT;
        for (const token of suff.reasons) pushUnique(reasons, token);
        if (reasons.length === 0) {
          reasons.push(EVIDENCE_REASONS.INSUFFICIENT_DISTINCT_EPISODES_OR_VARIATION);
        }
        reason = reasons[0];
      }
    }

    const contexts = computed.distinctEpisodes > 0 ? [threshold.context] : [];
    const sourceSegments = deriveSourceSegments(computed.episodes);
    const model = {
      key,
      state: evidenceState,
      status: evidenceState,
      reason,
      reasons: Object.freeze(reasons),
      unchanged: evidenceState !== EVIDENCE_STATES.READY,
      published: false,
      unit: threshold.unit,
      min: threshold.parameterMin,
      max: threshold.parameterMax,
      default: threshold.default,
      context: threshold.context,
      channel: threshold.channel,
      effectiveEpisodeCount: computed.effectiveEpisodeCount,
      distinctEpisodes: computed.distinctEpisodes,
      distinctEpisodeCount: computed.distinctEpisodes,
      representativeCount: computed.representativeCount,
      collapsedCorrelatedEpisodes: computed.collapsedCorrelatedEpisodes,
      exposureTicks: computed.exposureTicks,
      exposureSeconds: computed.exposureSeconds,
      observationCount: computed.frameObservationCount,
      shortEpisodeCount: computed.shortEpisodeCount,
      variedSpeedBands: computed.variedSpeedBands,
      requiresVariedSpeeds: threshold.requiresVariedSpeeds,
      requiredEffectiveEpisodes: threshold.minEpisodes,
      minimumEpisodeTicks: threshold.minimumEpisodeTicks,
      threshold,
      episodes: computed.episodes,
      contexts: Object.freeze(contexts),
      sourceSegments,
    };
    return deepFreeze(model);
  }

  function record(input) {
    if (state.disposed) {
      return refusal(EVIDENCE_REASONS.DISPOSED);
    }
    state.counters.attemptsTotal += 1;
    let inputKey;
    if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
      try {
        inputKey = input.key;
      } catch {
        inputKey = undefined;
      }
    }
    const qualified = qualifyEvidenceEntry(input);
    if (!qualified.ok) {
      recordRefusal(qualified, inputKey);
      return qualified;
    }
    const entry = qualified.entry;
    const key = entry.key;
    const episodeKey = `${entry.opportunityId}\u0000${entry.occurrence}`;
    let map = state.episodesByKey.get(key);
    const existing = map ? map.get(episodeKey) : undefined;

    if (!existing) {
      if (state.totalEpisodes >= config.maxEpisodes) {
        const limited = refusal(EVIDENCE_REASONS.EPISODE_LIMIT, {
          maxEpisodes: config.maxEpisodes,
        });
        recordRefusal(limited, null);
        return limited;
      }
      const identityUnits = entry.opportunityId.length
        + String(entry.occurrence).length
        + entry.segmentId.length
        + entry.correlatedWith.reduce((sum, ref) => sum + ref.length, 0);
      const created = {
        key,
        opportunityId: entry.opportunityId,
        occurrence: entry.occurrence,
        segmentId: entry.segmentId,
        observedTicks: entry.observedTicks,
        correlatedWith: [...entry.correlatedWith],
        value: entry.value,
        outcome: entry.outcome,
        speedMps: entry.speedMps,
        reactionTicks: entry.reactionTicks,
        observationCount: 1,
        identityUnits,
      };
      if (!map) {
        map = new Map();
        state.episodesByKey.set(key, map);
      }
      map.set(episodeKey, created);
      state.totalEpisodes += 1;
      state.retainedIdentityUnits += identityUnits;
      state.counters.episodesCreated += 1;
      return deepFreeze(success({
        created: true,
        updated: false,
        duplicate: false,
        key,
        episode: copyStoredEpisode(created),
      }));
    }

    const refSet = new Set(existing.correlatedWith);
    for (const ref of entry.correlatedWith) refSet.add(ref);
    const nextRefs = [...refSet].sort(compareCodeUnits);
    if (nextRefs.length > EVIDENCE_LIMITS.maxCorrelationRefs) {
      const limited = refusal(EVIDENCE_REASONS.CORRELATION_LIMIT, {
        field: 'correlatedWith',
        maxCorrelationRefs: EVIDENCE_LIMITS.maxCorrelationRefs,
      });
      recordRefusal(limited, null);
      return limited;
    }
    const nextIdentityUnits = existing.opportunityId.length
      + String(existing.occurrence).length
      + existing.segmentId.length
      + nextRefs.reduce((sum, ref) => sum + ref.length, 0);
    if (nextIdentityUnits > EVIDENCE_LIMITS.episodeIdentityCodeUnits) {
      const limited = refusal(EVIDENCE_REASONS.IDENTITY_LIMIT, { field: 'identity' });
      recordRefusal(limited, null);
      return limited;
    }
    existing.observedTicks = Math.max(existing.observedTicks, entry.observedTicks);
    existing.correlatedWith = nextRefs;
    if (entry.value !== null) existing.value = entry.value;
    if (entry.outcome !== EPISODE_OUTCOMES.OBSERVED) existing.outcome = entry.outcome;
    if (entry.speedMps !== null) existing.speedMps = entry.speedMps;
    if (entry.reactionTicks !== null) existing.reactionTicks = entry.reactionTicks;
    existing.observationCount += 1;
    state.retainedIdentityUnits += nextIdentityUnits - existing.identityUnits;
    existing.identityUnits = nextIdentityUnits;
    state.counters.episodesUpdated += 1;
    return deepFreeze(success({
      created: false,
      updated: true,
      duplicate: true,
      key,
      episode: copyStoredEpisode(existing),
    }));
  }

  function getKeyEvidence(key) {
    if (state.disposed) return null;
    const keyCheck = normalizeKeyToken(key);
    if (!keyCheck.ok) return null;
    return buildKeyEvidence(keyCheck.key, keyCheck.threshold);
  }

  function readModel() {
    const keys = [];
    const states = {
      NO_EVIDENCE: 0,
      INSUFFICIENT: 0,
      READY: 0,
      EXCLUDED: 0,
    };
    let keysWithEpisodes = 0;
    for (const threshold of THRESHOLD_LIST) {
      const model = buildKeyEvidence(threshold.key, threshold);
      keys.push(model);
      states[model.state] += 1;
      if (model.distinctEpisodes > 0) keysWithEpisodes += 1;
    }
    return deepFreeze({
      version: EVIDENCE_VERSION,
      schemaVersion: EVIDENCE_SCHEMA_VERSION,
      units: EVIDENCE_UNITS,
      tickHz: EVIDENCE_TICK_HZ,
      fixedDt: EVIDENCE_FIXED_DT,
      kind: 'evidence-ledger',
      limits: limitsSnapshot(),
      keys,
      states: Object.freeze(states),
      totals: Object.freeze({
        keys: keys.length,
        keysWithEpisodes,
        episodes: state.disposed ? 0 : state.totalEpisodes,
      }),
      counters: copyCounters(),
      memory: memorySnapshot(),
      disposed: state.disposed,
      lastRefusal: state.lastRefusal,
    });
  }

  function evaluateConfidence(key, candidate) {
    const evidence = getKeyEvidence(key);
    return evaluateEvidenceConfidence({ key, evidence, candidate });
  }

  function stats() {
    const memory = memorySnapshot();
    return deepFreeze({
      version: EVIDENCE_VERSION,
      schemaVersion: EVIDENCE_SCHEMA_VERSION,
      units: EVIDENCE_UNITS,
      tickHz: EVIDENCE_TICK_HZ,
      fixedDt: EVIDENCE_FIXED_DT,
      maxEpisodes: config.maxEpisodes,
      retained: state.disposed ? 0 : state.totalEpisodes,
      retainedKeys: state.disposed ? 0 : state.episodesByKey.size,
      identityUnits: state.disposed ? 0 : state.retainedIdentityUnits,
      estimatedBytes: memory.estimatedBytes,
      ceilingBytes,
      budgetBytes: EVIDENCE_LIMITS.budgetBytes,
      withinBudget: ceilingBytes <= EVIDENCE_LIMITS.budgetBytes,
      disposed: state.disposed,
      counters: copyCounters(),
      memory,
      lastRefusal: state.lastRefusal,
    });
  }

  function dispose() {
    if (state.disposed) {
      return deepFreeze({
        ok: true,
        disposed: true,
        alreadyDisposed: true,
        clearedEpisodes: 0,
      });
    }
    const clearedEpisodes = state.totalEpisodes;
    state.episodesByKey.clear();
    state.keyRefusals.clear();
    state.totalEpisodes = 0;
    state.retainedIdentityUnits = 0;
    state.disposed = true;
    return deepFreeze({
      ok: true,
      disposed: true,
      alreadyDisposed: false,
      clearedEpisodes,
    });
  }

  return Object.freeze({
    get config() { return config; },
    get maxEpisodes() { return config.maxEpisodes; },
    get disposed() { return state.disposed; },
    record,
    getKeyEvidence,
    readModel,
    evaluateConfidence,
    stats,
    getStats: stats,
    dispose,
  });
}
