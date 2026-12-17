/**
 * STOP and traffic-signal mission evaluator — schema `signals-objective-v1`
 * (PBI 330, Docs/MISSIONS.md §4.3).
 *
 * Contract: `evaluateSignalsObjective(input)` evaluates two real full stops of
 * at least 1.5 s each and zero attributable violations from validated
 * opportunity records, matching eligibility windows, real `FULL_STOP` facts
 * and real learned-estimator values. Each episode pairs a certain
 * (RESOLVED) `STOP`/`RED`/`GREEN` opportunity with its eligibility window;
 * identities are matched field-by-field and foreign/contradictory/duplicate
 * inputs are refused. A violation requires both observable halves: a real
 * certain `FAILURE` outcome and eligibility for the corresponding learned
 * estimator (`RED_CROSSED` -> `red_stop_probability`, `STOP_LINE_CROSSED` ->
 * `stop_full_probability`). `SignalConsequence` reports the exact estimator
 * value supplied by the caller (never recalculated) and never publishes a
 * profile. A real `FULL_STOP` shorter than 1.5 s stays a real `FULL_STOP` but
 * does not qualify; the result is `INSUFFICIENT_FULL_STOPS`, not a violation.
 * Traffic-forced stops (`stopCause` LEADER/QUEUE/BLOCKED on an
 * EXTERNAL_CONSTRAINT window) report `TRAFFIC_STOP` and are not violations;
 * blocked greens (source `FOLLOWING_QUEUE`) report `BLOCKED_GREEN`,
 * `reaction.applicable = false` and are excluded from `green_start_delay`.
 * A single violation fails the objective even when two full stops exist: no
 * total masks a violation. Closed verdicts: `VIOLATION`, `COMPLIANT`,
 * `TRAFFIC_STOP`, `BLOCKED_GREEN`, `EXTERNAL_CONSTRAINT`; closed explanations:
 * `RED_HELD`, `RED_CROSSED`, `STOP_LINE_HELD`, `STOP_LINE_CROSSED`,
 * `GREEN_RELEASED`, `GREEN_MISSED`, `TRAFFIC_STOP_NOT_VIOLATION`,
 * `BLOCKED_GREEN_NOT_VIOLATION`, `EXTERNAL_CONSTRAINT_NOT_VIOLATION`.
 * Accepted reactions on constrained windows are refused.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, wall clock, timers,
 * network, `Math.random`, profile store, learning job or XP write. Inputs are
 * never mutated; results are deeply frozen. Limits: 32 episodes and 32 full
 * stops per run, identity length 256 UTF-16 code units.
 *
 * Exports: `SIGNALS_OBJECTIVE_SCHEMA`, `SIGNALS_OBJECTIVE_STATES`,
 * `SIGNALS_OBJECTIVE_VERDICTS`, `SIGNALS_OBJECTIVE_EXPLANATIONS`,
 * `SIGNALS_OBJECTIVE_ESTIMATOR_LINKS`, `SIGNALS_OBJECTIVE_LIMITS`,
 * `SIGNALS_OBJECTIVE_REFUSAL_REASONS`, `SIGNALS_OBJECTIVE_DEFAULTS`,
 * `evaluateSignalsObjective`, `signalsObjectiveGate`.
 */
import {
  ELIGIBILITY_CAUSE_LABELS,
  ELIGIBILITY_CLASSES,
  ELIGIBILITY_LABELS,
  OUTCOME_BY_KIND,
  OUTCOME_CLASSIFICATION,
  OPPORTUNITY_KINDS,
  OPPORTUNITY_STATES,
  matchOpportunityWindow,
} from '../opportunities.js';
import {
  MISSION_EVALUATORS_VERSION,
  MISSION_OBSERVATION_EVENT_TYPES,
  cleanZero,
  deepFreeze,
  inspectPlainRecord,
  isBoundedId,
  isFiniteNumber,
  isNonNegativeSafeInteger,
  makeObservationLink,
  readOnlyFields,
  refusalResult,
  validateInputRecord,
  validateSubRecord,
} from './common.js';

export const SIGNALS_OBJECTIVE_SCHEMA = 'signals-objective-v1';

export const SIGNALS_OBJECTIVE_DEFAULTS = Object.freeze({
  minimumFullStops: 2,
  minimumStopDwellSeconds: 1.5,
  toleranceSeconds: 1e-9,
});

export const SIGNALS_OBJECTIVE_LIMITS = Object.freeze({
  maxEpisodes: 32,
  maxFullStops: 32,
  identityCodeUnits: 256,
  tickHz: 120,
});

export const SIGNALS_OBJECTIVE_STATES = Object.freeze({
  PASSED: 'PASSED',
  FAILED: 'FAILED',
  INSUFFICIENT_FULL_STOPS: 'INSUFFICIENT_FULL_STOPS',
});

export const SIGNALS_OBJECTIVE_VERDICTS = Object.freeze({
  VIOLATION: 'VIOLATION',
  COMPLIANT: 'COMPLIANT',
  TRAFFIC_STOP: 'TRAFFIC_STOP',
  BLOCKED_GREEN: 'BLOCKED_GREEN',
  EXTERNAL_CONSTRAINT: 'EXTERNAL_CONSTRAINT',
});

export const SIGNALS_OBJECTIVE_EXPLANATIONS = Object.freeze({
  RED_HELD: 'RED_HELD',
  RED_CROSSED: 'RED_CROSSED',
  STOP_LINE_HELD: 'STOP_LINE_HELD',
  STOP_LINE_CROSSED: 'STOP_LINE_CROSSED',
  GREEN_RELEASED: 'GREEN_RELEASED',
  GREEN_MISSED: 'GREEN_MISSED',
  TRAFFIC_STOP_NOT_VIOLATION: 'TRAFFIC_STOP_NOT_VIOLATION',
  BLOCKED_GREEN_NOT_VIOLATION: 'BLOCKED_GREEN_NOT_VIOLATION',
  EXTERNAL_CONSTRAINT_NOT_VIOLATION: 'EXTERNAL_CONSTRAINT_NOT_VIOLATION',
});

export const SIGNALS_OBJECTIVE_ESTIMATOR_LINKS = Object.freeze({
  RED_CROSSED: 'red_stop_probability',
  STOP_LINE_CROSSED: 'stop_full_probability',
});

export const SIGNALS_OBJECTIVE_REFUSAL_REASONS = Object.freeze({
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_NUMBER: 'INVALID_NUMBER',
  VALUE_OUT_OF_RANGE: 'VALUE_OUT_OF_RANGE',
  INVALID_ID: 'INVALID_ID',
  INVALID_TICK: 'INVALID_TICK',
  OUT_OF_ORDER: 'OUT_OF_ORDER',
  STYLE_SCORE_INPUT_REJECTED: 'STYLE_SCORE_INPUT_REJECTED',
  PRESENTATION_INPUT_REJECTED: 'PRESENTATION_INPUT_REJECTED',
  MISSING_EPISODES: 'MISSING_EPISODES',
  EPISODE_LIMIT: 'EPISODE_LIMIT',
  FULL_STOP_LIMIT: 'FULL_STOP_LIMIT',
  INVALID_OPPORTUNITY: 'INVALID_OPPORTUNITY',
  UNSUPPORTED_KIND: 'UNSUPPORTED_KIND',
  INCOMPLETE_OPPORTUNITY: 'INCOMPLETE_OPPORTUNITY',
  INVALID_OUTCOME: 'INVALID_OUTCOME',
  OUTCOME_KIND_MISMATCH: 'OUTCOME_KIND_MISMATCH',
  CONTRADICTORY_OUTCOME: 'CONTRADICTORY_OUTCOME',
  INVALID_WINDOW: 'INVALID_WINDOW',
  INVALID_LABEL: 'INVALID_LABEL',
  CONTRADICTORY_WINDOW: 'CONTRADICTORY_WINDOW',
  FOREIGN_WINDOW: 'FOREIGN_WINDOW',
  DUPLICATE_OPPORTUNITY: 'DUPLICATE_OPPORTUNITY',
  MISSING_STOP_CAUSE: 'MISSING_STOP_CAUSE',
  INVALID_STOP_CAUSE: 'INVALID_STOP_CAUSE',
  STOP_CAUSE_CONTRADICTION: 'STOP_CAUSE_CONTRADICTION',
  INVALID_SOURCE: 'INVALID_SOURCE',
  BLOCKED_GREEN_SOURCE_REQUIRED: 'BLOCKED_GREEN_SOURCE_REQUIRED',
  BLOCKED_GREEN_SOURCE_CONTRADICTION: 'BLOCKED_GREEN_SOURCE_CONTRADICTION',
  INVALID_REACTION: 'INVALID_REACTION',
  CONTRADICTORY_REACTION: 'CONTRADICTORY_REACTION',
  REACTION_ON_CONSTRAINED_WINDOW: 'REACTION_ON_CONSTRAINED_WINDOW',
  DUPLICATE_FULL_STOP: 'DUPLICATE_FULL_STOP',
  INVALID_FULL_STOP: 'INVALID_FULL_STOP',
  INVALID_FULL_STOP_TYPE: 'INVALID_FULL_STOP_TYPE',
  CONTRADICTORY_FULL_STOP: 'CONTRADICTORY_FULL_STOP',
  FOREIGN_OPPORTUNITY: 'FOREIGN_OPPORTUNITY',
  ESTIMATOR_INVALID: 'ESTIMATOR_INVALID',
  ESTIMATOR_KEY_MISMATCH: 'ESTIMATOR_KEY_MISMATCH',
  ESTIMATOR_UNAVAILABLE: 'ESTIMATOR_UNAVAILABLE',
  ESTIMATOR_PUBLISHED_REFUSED: 'ESTIMATOR_PUBLISHED_REFUSED',
  MISSING_ESTIMATOR_VALUE: 'MISSING_ESTIMATOR_VALUE',
  VIOLATION_NOT_ESTIMATOR_ELIGIBLE: 'VIOLATION_NOT_ESTIMATOR_ELIGIBLE',
});

const INPUT_KEYS = Object.freeze(['episodes', 'fullStops', 'estimators']);
const EPISODE_KEYS = Object.freeze(['opportunity', 'window', 'stopCause', 'source', 'reaction']);
const OPPORTUNITY_REQUIRED = Object.freeze([
  'opportunityId', 'occurrence', 'kind', 'sessionId', 'worldEpoch', 'vehicleId',
  'incarnation', 'segmentId', 'learningEligible', 'state', 'outcome',
]);
const OPPORTUNITY_KEYS = Object.freeze([
  'version', 'opportunityId', 'occurrence', 'kind', 'sessionId', 'worldEpoch',
  'vehicleId', 'incarnation', 'stimulus', 'segmentId', 'learningEligible',
  'segments', 'state', 'outcome', 'outcomeClass', 'outcomeSuccess',
  'outcomeViolation', 'outcomeTick', 'truncationReason', 'truncatedTick',
  'openTick', 'firstSeenTick', 'lastSeenTick', 'observationCount',
  'identityCodeUnits', 'segmentOverflowCount',
]);
const WINDOW_IDENTITY_REQUIRED = Object.freeze([
  'opportunityId', 'occurrence', 'kind', 'sessionId', 'worldEpoch', 'vehicleId',
  'incarnation', 'segmentId',
]);
const WINDOW_KEYS = Object.freeze([
  'version', 'opportunityId', 'occurrence', 'kind', 'sessionId', 'worldEpoch',
  'vehicleId', 'incarnation', 'segmentId', 'segmentMode', 'learningEligible',
  'label', 'class', 'cause', 'precedence', 'observability', 'firstSeenTick',
  'lastSeenTick', 'observationCount', 'reactionWindowOpened',
  'reactionOpenedTick', 'reactionSample', 'preferenceUsable',
  'reclassifications', 'reactionRefusalCount', 'lastReactionRefusal',
  'identityCodeUnits',
]);
const REACTION_SAMPLE_KEYS = Object.freeze([
  'opportunityId', 'occurrence', 'kind', 'sessionId', 'worldEpoch', 'vehicleId',
  'incarnation', 'segmentId', 'openedTick', 'responseTick', 'durationTicks',
  'durationSeconds', 'reactionTicks', 'reactionSeconds', 'preferenceUsable',
]);
const EPISODE_REACTION_KEYS = Object.freeze([
  'accepted', 'applicable', 'durationTicks', 'durationSeconds', 'preferenceUsable',
]);
const FULL_STOP_KEYS = Object.freeze([
  'eventId', 'type', 'tick', 'opportunityId', 'stopLineId', 'durationS',
  'stationaryDurationS', 'dwellTicks', 'full',
]);
const ESTIMATOR_CONTAINER_KEYS = Object.freeze([
  'red_stop_probability', 'stop_full_probability',
]);
const STOP_CAUSE_VALUES = Object.freeze(['STOP_LINE', 'LEADER', 'QUEUE', 'BLOCKED']);
const TRAFFIC_STOP_CAUSES = new Set(['LEADER', 'QUEUE', 'BLOCKED']);
const STOP_CAUSE_SET = new Set(STOP_CAUSE_VALUES);
const BLOCKED_GREEN_SOURCE = 'FOLLOWING_QUEUE';
const SEGMENT_MODE_VALUES = Object.freeze(['AUTO', 'MANUAL', 'LEARNING']);
const SEGMENT_MODE_SET = new Set(SEGMENT_MODE_VALUES);
const ALLOWED_EPISODE_KINDS = new Set([
  OPPORTUNITY_KINDS.STOP,
  OPPORTUNITY_KINDS.RED,
  OPPORTUNITY_KINDS.GREEN,
]);
const TICK_HZ = SIGNALS_OBJECTIVE_LIMITS.tickHz;
const DURATION_TOLERANCE = SIGNALS_OBJECTIVE_DEFAULTS.toleranceSeconds;
const STOP_VERDICT_EPISODES = new Set([OPPORTUNITY_KINDS.STOP]);

function emptyCounts() {
  return {
    episodes: 0,
    certain: 0,
    violations: 0,
    compliant: 0,
    trafficStops: 0,
    blockedGreens: 0,
    externalConstraints: 0,
    redHeld: 0,
    redCrossed: 0,
    stopLineHeld: 0,
    stopLineCrossed: 0,
    greenReleased: 0,
    greenMissed: 0,
    fullStops: 0,
    qualifyingFullStops: 0,
    shortFullStops: 0,
  };
}

function baseSignalsResult() {
  return {
    schema: SIGNALS_OBJECTIVE_SCHEMA,
    schemaVersion: 1,
    version: MISSION_EVALUATORS_VERSION,
    minimumFullStops: SIGNALS_OBJECTIVE_DEFAULTS.minimumFullStops,
    minimumStopDwellSeconds: SIGNALS_OBJECTIVE_DEFAULTS.minimumStopDwellSeconds,
    toleranceSeconds: SIGNALS_OBJECTIVE_DEFAULTS.toleranceSeconds,
    counts: emptyCounts(),
    verdicts: [],
    violations: [],
    fullStops: [],
    qualifyingFullStopEventIds: [],
    validatedOpportunities: [],
    observationLinks: [],
    signalConsequences: {},
    estimatorCoverage: {
      red_stop_probability: {
        eligibleEpisodes: 0,
        excludedExternalConstraint: 0,
        excludedOther: 0,
        violations: 0,
      },
      stop_full_probability: {
        eligibleEpisodes: 0,
        excludedExternalConstraint: 0,
        excludedOther: 0,
        trafficStopsExcluded: 0,
        violations: 0,
      },
      green_start_delay: {
        includedReactionSamples: 0,
        blockedGreenExcluded: 0,
        ticksTotal: 0,
        secondsTotal: 0,
      },
    },
    greenReactions: {
      samples: 0,
      includedSamples: 0,
      excludedBlockedGreen: 0,
      ticksTotal: 0,
      secondsTotal: 0,
    },
    failureReasons: [],
  };
}

function refuse(reason, field, extras = {}) {
  return refusalResult(
    SIGNALS_OBJECTIVE_SCHEMA,
    baseSignalsResult(),
    reason,
    field,
    extras,
  );
}

function validateOpportunity(rawOpportunity, path) {
  const inspected = validateSubRecord(rawOpportunity, OPPORTUNITY_KEYS, SIGNALS_OBJECTIVE_REFUSAL_REASONS, path);
  if (!inspected.ok) return inspected;
  const item = inspected.fields;
  for (const name of OPPORTUNITY_REQUIRED) {
    if (!item.has(name)) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, field: `${path}.${name}` };
    }
  }
  const opportunityId = item.get('opportunityId');
  if (!isBoundedId(opportunityId, SIGNALS_OBJECTIVE_LIMITS.identityCodeUnits)) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.opportunityId` };
  }
  const occurrence = item.get('occurrence');
  if (!isNonNegativeSafeInteger(occurrence)) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_FIELD, field: `${path}.occurrence` };
  }
  const kind = item.get('kind');
  if (typeof kind !== 'string' || !OPPORTUNITY_KINDS[kind]) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_OPPORTUNITY, field: `${path}.kind` };
  }
  if (!ALLOWED_EPISODE_KINDS.has(kind)) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.UNSUPPORTED_KIND, field: `${path}.kind` };
  }
  const sessionId = item.get('sessionId');
  if (!isBoundedId(sessionId, SIGNALS_OBJECTIVE_LIMITS.identityCodeUnits)) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.sessionId` };
  }
  const worldEpoch = item.get('worldEpoch');
  if (!isNonNegativeSafeInteger(worldEpoch)) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_FIELD, field: `${path}.worldEpoch` };
  }
  const vehicleId = item.get('vehicleId');
  if (!isBoundedId(vehicleId, SIGNALS_OBJECTIVE_LIMITS.identityCodeUnits)) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.vehicleId` };
  }
  const incarnation = item.get('incarnation');
  if (!isNonNegativeSafeInteger(incarnation)) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_FIELD, field: `${path}.incarnation` };
  }
  const segmentId = item.get('segmentId');
  if (!isBoundedId(segmentId, SIGNALS_OBJECTIVE_LIMITS.identityCodeUnits)) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.segmentId` };
  }
  const learningEligible = item.get('learningEligible');
  if (typeof learningEligible !== 'boolean') {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_FIELD, field: `${path}.learningEligible` };
  }
  const state = item.get('state');
  if (state !== OPPORTUNITY_STATES.RESOLVED) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INCOMPLETE_OPPORTUNITY, field: `${path}.state` };
  }
  const outcome = item.get('outcome');
  const spec = OUTCOME_BY_KIND[kind];
  if (typeof outcome !== 'string' || !spec.outcomes.includes(outcome)) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.OUTCOME_KIND_MISMATCH, field: `${path}.outcome` };
  }
  const classification = OUTCOME_CLASSIFICATION[outcome];
  const expectedClass = classification.success ? 'SUCCESS' : 'FAILURE';
  if (item.has('outcomeClass')) {
    if (item.get('outcomeClass') !== expectedClass) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_OUTCOME, field: `${path}.outcomeClass` };
    }
  }
  if (item.has('outcomeSuccess')) {
    if (item.get('outcomeSuccess') !== classification.success) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_OUTCOME, field: `${path}.outcomeSuccess` };
    }
  }
  if (item.has('outcomeViolation')) {
    if (item.get('outcomeViolation') !== classification.violation) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_OUTCOME, field: `${path}.outcomeViolation` };
    }
  }
  if (item.has('outcomeTick') && item.get('outcomeTick') !== null) {
    if (!isNonNegativeSafeInteger(item.get('outcomeTick'))) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_TICK, field: `${path}.outcomeTick` };
    }
  }
  return {
    ok: true,
    opportunity: {
      opportunityId,
      occurrence,
      kind,
      sessionId,
      worldEpoch,
      vehicleId,
      incarnation,
      segmentId,
      learningEligible,
      state,
      outcome,
      outcomeClass: expectedClass,
      outcomeSuccess: classification.success,
      outcomeViolation: classification.violation,
      outcomeTick: item.has('outcomeTick') ? item.get('outcomeTick') : null,
    },
  };
}

function validateReactionSample(rawSample, path, window) {
  if (rawSample === null || rawSample === undefined) return { ok: true, sample: null };
  const inspected = validateSubRecord(rawSample, REACTION_SAMPLE_KEYS, SIGNALS_OBJECTIVE_REFUSAL_REASONS, path);
  if (!inspected.ok) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_REACTION, field: inspected.field };
  }
  const item = inspected.fields;
  for (const field of WINDOW_IDENTITY_REQUIRED) {
    if (!item.has(field) || item.get(field) !== window[field]) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_REACTION, field: `${path}.${field}` };
    }
  }
  const openedTick = item.get('openedTick');
  const responseTick = item.get('responseTick');
  const durationTicks = item.get('durationTicks');
  const durationSeconds = item.get('durationSeconds');
  if (!isNonNegativeSafeInteger(openedTick) || !isNonNegativeSafeInteger(responseTick)) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_TICK, field: `${path}.openedTick` };
  }
  if (responseTick < openedTick) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.OUT_OF_ORDER, field: `${path}.responseTick` };
  }
  if (!isNonNegativeSafeInteger(durationTicks) || durationTicks !== responseTick - openedTick) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_REACTION, field: `${path}.durationTicks` };
  }
  if (!isFiniteNumber(durationSeconds)
    || Math.abs(durationSeconds - durationTicks / TICK_HZ) > 1e-9) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_REACTION, field: `${path}.durationSeconds` };
  }
  if (item.has('reactionTicks') && item.get('reactionTicks') !== durationTicks) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_REACTION, field: `${path}.reactionTicks` };
  }
  if (item.has('reactionSeconds')
    && (!isFiniteNumber(item.get('reactionSeconds'))
      || Math.abs(item.get('reactionSeconds') - durationSeconds) > 1e-9)) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_REACTION, field: `${path}.reactionSeconds` };
  }
  if (item.has('preferenceUsable') && typeof item.get('preferenceUsable') !== 'boolean') {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_REACTION, field: `${path}.preferenceUsable` };
  }
  return {
    ok: true,
    sample: {
      openedTick,
      responseTick,
      durationTicks,
      durationSeconds,
      preferenceUsable: item.has('preferenceUsable') ? item.get('preferenceUsable') : true,
    },
  };
}

function validateWindow(rawWindow, path, opportunity) {
  const inspected = validateSubRecord(rawWindow, WINDOW_KEYS, SIGNALS_OBJECTIVE_REFUSAL_REASONS, path);
  if (!inspected.ok) return inspected;
  const item = inspected.fields;
  for (const name of [...WINDOW_IDENTITY_REQUIRED, 'label', 'class']) {
    if (!item.has(name)) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, field: `${path}.${name}` };
    }
  }
  const matching = matchOpportunityWindow(opportunity, rawWindow);
  if (!matching.ok) {
    return {
      ok: false,
      reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.FOREIGN_WINDOW,
      field: path,
    };
  }
  const label = item.get('label');
  if (typeof label !== 'string' || !ELIGIBILITY_LABELS[label]) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_LABEL, field: `${path}.label` };
  }
  const expectedClass = ELIGIBILITY_LABELS[label].class;
  if (item.get('class') !== expectedClass) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_WINDOW, field: `${path}.class` };
  }
  let cause = null;
  if (item.has('cause') && item.get('cause') !== null) {
    cause = item.get('cause');
    if (typeof cause !== 'string' || ELIGIBILITY_CAUSE_LABELS[cause] === undefined) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_WINDOW, field: `${path}.cause` };
    }
    if (ELIGIBILITY_CAUSE_LABELS[cause] !== label) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_WINDOW, field: `${path}.cause` };
    }
  }
  if (item.has('segmentMode')) {
    const mode = item.get('segmentMode');
    if (typeof mode !== 'string' || !SEGMENT_MODE_SET.has(mode)) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_WINDOW, field: `${path}.segmentMode` };
    }
  }
  if (item.has('learningEligible')) {
    const eligible = item.get('learningEligible');
    if (typeof eligible !== 'boolean') {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_WINDOW, field: `${path}.learningEligible` };
    }
    if (eligible !== opportunity.learningEligible) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_WINDOW, field: `${path}.learningEligible` };
    }
  }
  if (item.has('reactionWindowOpened') && typeof item.get('reactionWindowOpened') !== 'boolean') {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_WINDOW, field: `${path}.reactionWindowOpened` };
  }
  if (item.has('reactionOpenedTick') && item.get('reactionOpenedTick') !== null) {
    if (!isNonNegativeSafeInteger(item.get('reactionOpenedTick'))) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_TICK, field: `${path}.reactionOpenedTick` };
    }
  }
  const windowSummary = {
    opportunityId: opportunity.opportunityId,
    occurrence: opportunity.occurrence,
    kind: opportunity.kind,
    sessionId: opportunity.sessionId,
    worldEpoch: opportunity.worldEpoch,
    vehicleId: opportunity.vehicleId,
    incarnation: opportunity.incarnation,
    segmentId: opportunity.segmentId,
  };
  const reactionSample = item.has('reactionSample')
    ? validateReactionSample(item.get('reactionSample'), `${path}.reactionSample`, windowSummary)
    : { ok: true, sample: null };
  if (!reactionSample.ok) return reactionSample;
  return {
    ok: true,
    window: {
      ...windowSummary,
      label,
      class: expectedClass,
      cause,
      segmentMode: item.has('segmentMode') ? item.get('segmentMode') : null,
      learningEligible: item.has('learningEligible') ? item.get('learningEligible') : null,
      reactionWindowOpened: item.has('reactionWindowOpened') ? item.get('reactionWindowOpened') : false,
      reactionOpenedTick: item.has('reactionOpenedTick') ? item.get('reactionOpenedTick') : null,
      reactionSample: reactionSample.sample,
    },
  };
}

function validateEpisodeReaction(rawReaction, path, window, blockedGreen) {
  if (rawReaction === undefined || rawReaction === null) {
    return { ok: true, reaction: null };
  }
  const inspected = validateSubRecord(rawReaction, EPISODE_REACTION_KEYS, SIGNALS_OBJECTIVE_REFUSAL_REASONS, path);
  if (!inspected.ok) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_REACTION, field: path };
  }
  const item = inspected.fields;
  let accepted = false;
  if (item.has('accepted')) {
    accepted = item.get('accepted');
    if (typeof accepted !== 'boolean') {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_REACTION, field: `${path}.accepted` };
    }
  }
  let applicable = null;
  if (item.has('applicable')) {
    applicable = item.get('applicable');
    if (typeof applicable !== 'boolean') {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_REACTION, field: `${path}.applicable` };
    }
  }
  let durationTicks = null;
  let durationSeconds = null;
  if (accepted) {
    durationTicks = item.has('durationTicks') ? item.get('durationTicks') : null;
    if (durationTicks !== null && (!isNonNegativeSafeInteger(durationTicks) || durationTicks < 0)) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_REACTION, field: `${path}.durationTicks` };
    }
    if (item.has('durationSeconds') && item.get('durationSeconds') !== null) {
      durationSeconds = item.get('durationSeconds');
      if (!isFiniteNumber(durationSeconds) || durationSeconds < 0) {
        return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_REACTION, field: `${path}.durationSeconds` };
      }
      if (durationTicks !== null && Math.abs(durationSeconds - durationTicks / TICK_HZ) > 1e-9) {
        return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_REACTION, field: `${path}.durationSeconds` };
      }
      if (durationTicks === null) {
        const derived = durationSeconds * TICK_HZ;
        const rounded = Math.round(derived);
        if (Math.abs(derived - rounded) > 1e-9) {
          return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_REACTION, field: `${path}.durationSeconds` };
        }
        durationTicks = rounded;
      }
    }
    if (durationTicks === null) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_REACTION, field: `${path}.durationTicks` };
    }
    if (durationSeconds === null) {
      durationSeconds = durationTicks / TICK_HZ;
    }
  }
  if (item.has('preferenceUsable') && typeof item.get('preferenceUsable') !== 'boolean') {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_REACTION, field: `${path}.preferenceUsable` };
  }
  if (accepted) {
    if (window.class !== ELIGIBILITY_CLASSES.ELIGIBLE || blockedGreen) {
      return {
        ok: false,
        reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.REACTION_ON_CONSTRAINED_WINDOW,
        field: `${path}.accepted`,
      };
    }
    if (applicable === false) {
      return {
        ok: false,
        reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_REACTION,
        field: `${path}.applicable`,
      };
    }
  }
  if (blockedGreen && applicable === true) {
    return {
      ok: false,
      reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_REACTION,
      field: `${path}.applicable`,
    };
  }
  return {
    ok: true,
    reaction: {
      accepted,
      applicable: applicable === null ? null : applicable,
      durationTicks,
      durationSeconds,
      preferenceUsable: item.has('preferenceUsable') ? item.get('preferenceUsable') : null,
    },
  };
}

function parseEpisode(rawEpisode, path, index, seenKeys, stopOpportunityIds) {
  const inspected = validateSubRecord(rawEpisode, EPISODE_KEYS, SIGNALS_OBJECTIVE_REFUSAL_REASONS, path);
  if (!inspected.ok) return inspected;
  const item = inspected.fields;
  for (const name of ['opportunity', 'window']) {
    if (!item.has(name)) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, field: `${path}.${name}` };
    }
  }
  const oppResult = validateOpportunity(item.get('opportunity'), `${path}.opportunity`);
  if (!oppResult.ok) return oppResult;
  const opportunity = oppResult.opportunity;
  const key = `${opportunity.opportunityId}\u0000${opportunity.occurrence}`;
  if (seenKeys.has(key)) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.DUPLICATE_OPPORTUNITY, field: `${path}.opportunity.opportunityId` };
  }
  seenKeys.add(key);
  const windowResult = validateWindow(item.get('window'), `${path}.window`, opportunity);
  if (!windowResult.ok) return windowResult;
  const window = windowResult.window;

  let stopCause = null;
  if (opportunity.kind === OPPORTUNITY_KINDS.STOP) {
    if (!item.has('stopCause')) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.MISSING_STOP_CAUSE, field: `${path}.stopCause` };
    }
    stopCause = item.get('stopCause');
    if (typeof stopCause !== 'string' || !STOP_CAUSE_SET.has(stopCause)) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_STOP_CAUSE, field: `${path}.stopCause` };
    }
    if (TRAFFIC_STOP_CAUSES.has(stopCause)
      && window.class !== ELIGIBILITY_CLASSES.EXTERNAL_CONSTRAINT) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.STOP_CAUSE_CONTRADICTION, field: `${path}.stopCause` };
    }
    stopOpportunityIds.add(opportunity.opportunityId);
  } else if (item.has('stopCause')) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_FIELD, field: `${path}.stopCause` };
  }

  let source = null;
  if (item.has('source')) {
    source = item.get('source');
    if (source !== BLOCKED_GREEN_SOURCE) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_SOURCE, field: `${path}.source` };
    }
    if (opportunity.kind !== OPPORTUNITY_KINDS.GREEN) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_FIELD, field: `${path}.source` };
    }
  }
  const windowBlocksGreen = window.label === 'BLOCKED_GREEN'
    || window.cause === 'GREEN_EXIT_BLOCKED';
  const sourceMarksBlockedGreen = source === BLOCKED_GREEN_SOURCE;
  if (windowBlocksGreen && source !== BLOCKED_GREEN_SOURCE) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.BLOCKED_GREEN_SOURCE_REQUIRED, field: `${path}.source` };
  }
  if (sourceMarksBlockedGreen && !windowBlocksGreen) {
    return {
      ok: false,
      reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.BLOCKED_GREEN_SOURCE_CONTRADICTION,
      field: `${path}.source`,
    };
  }
  const blockedGreen = windowBlocksGreen && sourceMarksBlockedGreen;

  const acceptedReactionOnConstrained = window.class !== ELIGIBILITY_CLASSES.ELIGIBLE
    && window.reactionSample !== null;
  if (acceptedReactionOnConstrained) {
    return {
      ok: false,
      reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.REACTION_ON_CONSTRAINED_WINDOW,
      field: `${path}.window.reactionSample`,
    };
  }
  const episodeReaction = validateEpisodeReaction(item.get('reaction'), `${path}.reaction`, window, blockedGreen);
  if (!episodeReaction.ok) return episodeReaction;
  if (episodeReaction.reaction && episodeReaction.reaction.accepted
    && (window.class !== ELIGIBILITY_CLASSES.ELIGIBLE || blockedGreen)) {
    return {
      ok: false,
      reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.REACTION_ON_CONSTRAINED_WINDOW,
      field: `${path}.reaction.accepted`,
    };
  }

  return {
    ok: true,
    episode: {
      index,
      opportunity,
      window,
      stopCause,
      source,
      blockedGreen,
      reactionSample: window.reactionSample,
      episodeReaction: episodeReaction.reaction,
    },
  };
}

function parseFullStops(rawFullStops, stopOpportunityIds) {
  if (rawFullStops === undefined) return { ok: true, fullStops: [] };
  if (!Array.isArray(rawFullStops)) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_FULL_STOP, field: 'fullStops' };
  }
  if (rawFullStops.length > SIGNALS_OBJECTIVE_LIMITS.maxFullStops) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.FULL_STOP_LIMIT, field: 'fullStops' };
  }
  const fullStops = [];
  const seenEventIds = new Set();
  for (let index = 0; index < rawFullStops.length; index += 1) {
    const path = `fullStops[${index}]`;
    const inspected = validateSubRecord(rawFullStops[index], FULL_STOP_KEYS, SIGNALS_OBJECTIVE_REFUSAL_REASONS, path);
    if (!inspected.ok) return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_FULL_STOP, field: inspected.field };
    const item = inspected.fields;
    if (item.has('type') && item.get('type') !== MISSION_OBSERVATION_EVENT_TYPES.FULL_STOP) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_FULL_STOP_TYPE, field: `${path}.type` };
    }
    if (item.has('full') && item.get('full') !== true) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_FULL_STOP, field: `${path}.full` };
    }
    for (const name of ['eventId', 'tick', 'opportunityId']) {
      if (!item.has(name)) {
        return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, field: `${path}.${name}` };
      }
    }
    const eventId = item.get('eventId');
    if (!isBoundedId(eventId, SIGNALS_OBJECTIVE_LIMITS.identityCodeUnits)) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.eventId` };
    }
    if (seenEventIds.has(eventId)) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.DUPLICATE_FULL_STOP, field: `${path}.eventId` };
    }
    seenEventIds.add(eventId);
    const tick = item.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_TICK, field: `${path}.tick` };
    }
    const opportunityId = item.get('opportunityId');
    if (!isBoundedId(opportunityId, SIGNALS_OBJECTIVE_LIMITS.identityCodeUnits)) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.opportunityId` };
    }
    if (!stopOpportunityIds.has(opportunityId)) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.FOREIGN_OPPORTUNITY, field: `${path}.opportunityId` };
    }
    let stopLineId = null;
    if (item.has('stopLineId')) {
      stopLineId = item.get('stopLineId');
      if (!isBoundedId(stopLineId, SIGNALS_OBJECTIVE_LIMITS.identityCodeUnits)) {
        return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.stopLineId` };
      }
    }
    const durations = [];
    if (item.has('durationS')) {
      const value = item.get('durationS');
      if (!isFiniteNumber(value) || value < 0) {
        return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_NUMBER, field: `${path}.durationS` };
      }
      durations.push(cleanZero(value));
    }
    if (item.has('stationaryDurationS')) {
      const value = item.get('stationaryDurationS');
      if (!isFiniteNumber(value) || value < 0) {
        return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_NUMBER, field: `${path}.stationaryDurationS` };
      }
      durations.push(cleanZero(value));
    }
    let dwellTicks = null;
    if (item.has('dwellTicks')) {
      dwellTicks = item.get('dwellTicks');
      if (!isNonNegativeSafeInteger(dwellTicks)) {
        return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_TICK, field: `${path}.dwellTicks` };
      }
    }
    if (durations.length === 0 && dwellTicks === null) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, field: `${path}.durationS` };
    }
    if (durations.length === 2 && Math.abs(durations[0] - durations[1]) > DURATION_TOLERANCE) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_FULL_STOP, field: `${path}.stationaryDurationS` };
    }
    let durationS = durations.length > 0 ? durations[0] : dwellTicks / TICK_HZ;
    if (dwellTicks !== null && Math.abs(dwellTicks / TICK_HZ - durationS) > DURATION_TOLERANCE) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_FULL_STOP, field: `${path}.dwellTicks` };
    }
    durationS = cleanZero(durationS);
    const qualifies = durationS + DURATION_TOLERANCE >= SIGNALS_OBJECTIVE_DEFAULTS.minimumStopDwellSeconds;
    fullStops.push({
      eventId,
      type: MISSION_OBSERVATION_EVENT_TYPES.FULL_STOP,
      tick,
      opportunityId,
      stopLineId,
      dwellTicks,
      durationS,
      qualifies,
    });
  }
  return { ok: true, fullStops };
}

function parseEstimatorValue(rawValue, key, path) {
  if (rawValue === undefined || rawValue === null) {
    return { ok: true, estimator: null };
  }
  if (typeof rawValue === 'number') {
    if (!isFiniteNumber(rawValue) || rawValue < 0 || rawValue > 1) {
      return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.ESTIMATOR_UNAVAILABLE, field: path };
    }
    return {
      ok: true,
      estimator: {
        estimatorKey: key,
        estimatorValue: cleanZero(rawValue),
        estimatorStatus: 'CANDIDATE',
      },
    };
  }
  const inspected = inspectPlainRecord(rawValue, SIGNALS_OBJECTIVE_REFUSAL_REASONS);
  if (!inspected.ok) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.ESTIMATOR_INVALID, field: path };
  }
  const estimatorFields = inspected.fields;
  const value = estimatorFields.get('value');
  if (estimatorFields.has('key') && estimatorFields.get('key') !== null
    && estimatorFields.get('key') !== key) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.ESTIMATOR_KEY_MISMATCH, field: `${path}.key` };
  }
  if (estimatorFields.get('published') === true || estimatorFields.get('mutatesProfile') === true) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.ESTIMATOR_PUBLISHED_REFUSED, field: path };
  }
  const status = estimatorFields.has('status') ? estimatorFields.get('status') : 'CANDIDATE';
  if (status !== 'CANDIDATE') {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.ESTIMATOR_UNAVAILABLE, field: `${path}.status` };
  }
  if (!isFiniteNumber(value) || value < 0 || value > 1) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.ESTIMATOR_UNAVAILABLE, field: `${path}.value` };
  }
  return {
    ok: true,
    estimator: {
      estimatorKey: key,
      estimatorValue: cleanZero(value),
      estimatorStatus: status,
    },
  };
}

function parseEstimators(rawEstimators) {
  if (rawEstimators === undefined) {
    return { ok: true, estimators: { red_stop_probability: null, stop_full_probability: null } };
  }
  const inspected = validateSubRecord(
    rawEstimators,
    ESTIMATOR_CONTAINER_KEYS,
    SIGNALS_OBJECTIVE_REFUSAL_REASONS,
    'estimators',
  );
  if (!inspected.ok) {
    return { ok: false, reason: SIGNALS_OBJECTIVE_REFUSAL_REASONS.ESTIMATOR_INVALID, field: inspected.field };
  }
  const parsed = {};
  for (const key of ESTIMATOR_CONTAINER_KEYS) {
    const result = parseEstimatorValue(
      inspected.fields.has(key) ? inspected.fields.get(key) : undefined,
      key,
      `estimators.${key}`,
    );
    if (!result.ok) return result;
    parsed[key] = result.estimator;
  }
  return { ok: true, estimators: parsed };
}

function evaluateReaction(episode) {
  const { window, episodeReaction, blockedGreen, opportunity } = episode;
  const sample = window.reactionSample;
  const acceptedBySample = sample !== null;
  const acceptedByEpisode = episodeReaction !== null && episodeReaction.accepted === true;
  const accepted = acceptedBySample || acceptedByEpisode;
  if (blockedGreen) {
    return {
      applicable: false,
      accepted: false,
      durationTicks: null,
      durationSeconds: null,
      includedInGreenStartDelay: false,
    };
  }
  const applicable = window.class === ELIGIBILITY_CLASSES.ELIGIBLE;
  if (!accepted || !applicable) {
    return {
      applicable,
      accepted: false,
      durationTicks: null,
      durationSeconds: null,
      includedInGreenStartDelay: false,
    };
  }
  const durationTicks = sample !== null
    ? sample.durationTicks
    : episodeReaction.durationTicks;
  const durationSeconds = sample !== null
    ? sample.durationSeconds
    : episodeReaction.durationSeconds;
  if (sample !== null && episodeReaction !== null && episodeReaction.accepted) {
    if (episodeReaction.durationTicks !== null && episodeReaction.durationTicks !== durationTicks) {
      return {
        invalid: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_REACTION,
      };
    }
    if (episodeReaction.durationSeconds !== null
      && Math.abs(episodeReaction.durationSeconds - durationSeconds) > 1e-9) {
      return {
        invalid: SIGNALS_OBJECTIVE_REFUSAL_REASONS.CONTRADICTORY_REACTION,
      };
    }
  }
  const includedInGreenStartDelay = opportunity.kind === OPPORTUNITY_KINDS.GREEN
    && opportunity.outcome === OUTCOME_BY_KIND.GREEN.success;
  return {
    applicable: true,
    accepted: true,
    durationTicks,
    durationSeconds,
    includedInGreenStartDelay,
  };
}

function classifyEpisode(episode) {
  const { opportunity, window, stopCause, blockedGreen } = episode;
  const kind = opportunity.kind;
  const outcome = opportunity.outcome;
  const success = opportunity.outcomeSuccess;
  let verdict;
  let explanation;
  let violationExplanation = null;

  if (success) {
    if (blockedGreen) {
      verdict = SIGNALS_OBJECTIVE_VERDICTS.BLOCKED_GREEN;
      explanation = SIGNALS_OBJECTIVE_EXPLANATIONS.BLOCKED_GREEN_NOT_VIOLATION;
    } else if (kind === OPPORTUNITY_KINDS.RED) {
      verdict = SIGNALS_OBJECTIVE_VERDICTS.COMPLIANT;
      explanation = SIGNALS_OBJECTIVE_EXPLANATIONS.RED_HELD;
    } else if (kind === OPPORTUNITY_KINDS.STOP) {
      verdict = SIGNALS_OBJECTIVE_VERDICTS.COMPLIANT;
      explanation = SIGNALS_OBJECTIVE_EXPLANATIONS.STOP_LINE_HELD;
    } else {
      verdict = SIGNALS_OBJECTIVE_VERDICTS.COMPLIANT;
      explanation = SIGNALS_OBJECTIVE_EXPLANATIONS.GREEN_RELEASED;
    }
  } else if (kind === OPPORTUNITY_KINDS.STOP) {
    if (TRAFFIC_STOP_CAUSES.has(stopCause)) {
      verdict = SIGNALS_OBJECTIVE_VERDICTS.TRAFFIC_STOP;
      explanation = SIGNALS_OBJECTIVE_EXPLANATIONS.TRAFFIC_STOP_NOT_VIOLATION;
    } else if (window.class === ELIGIBILITY_CLASSES.ELIGIBLE) {
      verdict = SIGNALS_OBJECTIVE_VERDICTS.VIOLATION;
      explanation = SIGNALS_OBJECTIVE_EXPLANATIONS.STOP_LINE_CROSSED;
      violationExplanation = SIGNALS_OBJECTIVE_EXPLANATIONS.STOP_LINE_CROSSED;
    } else {
      verdict = SIGNALS_OBJECTIVE_VERDICTS.EXTERNAL_CONSTRAINT;
      explanation = SIGNALS_OBJECTIVE_EXPLANATIONS.EXTERNAL_CONSTRAINT_NOT_VIOLATION;
    }
  } else if (kind === OPPORTUNITY_KINDS.RED) {
    if (window.class === ELIGIBILITY_CLASSES.ELIGIBLE) {
      verdict = SIGNALS_OBJECTIVE_VERDICTS.VIOLATION;
      explanation = SIGNALS_OBJECTIVE_EXPLANATIONS.RED_CROSSED;
      violationExplanation = SIGNALS_OBJECTIVE_EXPLANATIONS.RED_CROSSED;
    } else {
      verdict = SIGNALS_OBJECTIVE_VERDICTS.EXTERNAL_CONSTRAINT;
      explanation = SIGNALS_OBJECTIVE_EXPLANATIONS.EXTERNAL_CONSTRAINT_NOT_VIOLATION;
    }
  } else if (blockedGreen) {
    verdict = SIGNALS_OBJECTIVE_VERDICTS.BLOCKED_GREEN;
    explanation = SIGNALS_OBJECTIVE_EXPLANATIONS.BLOCKED_GREEN_NOT_VIOLATION;
  } else if (window.class === ELIGIBILITY_CLASSES.ELIGIBLE) {
    // Missed green is a real failure outcome but not a violation in the
    // behavior classification table; it never completes/aborts the gate alone.
    verdict = SIGNALS_OBJECTIVE_VERDICTS.COMPLIANT;
    explanation = SIGNALS_OBJECTIVE_EXPLANATIONS.GREEN_MISSED;
  } else {
    verdict = SIGNALS_OBJECTIVE_VERDICTS.EXTERNAL_CONSTRAINT;
    explanation = SIGNALS_OBJECTIVE_EXPLANATIONS.EXTERNAL_CONSTRAINT_NOT_VIOLATION;
  }

  const estimatorEligible = opportunity.learningEligible === true
    && (window.learningEligible === null || window.learningEligible === true)
    && (window.segmentMode === null || window.segmentMode === 'LEARNING')
    && window.label === 'FREE_TRAFFIC'
    && window.class === ELIGIBILITY_CLASSES.ELIGIBLE;
  const entersEstimator = estimatorEligible && opportunity.outcomeViolation === true;
  return { verdict, explanation, violationExplanation, entersEstimator, estimatorEligible };
}

function incrementCount(counts, episode, verdict) {
  counts.episodes += 1;
  counts.certain += 1;
  if (verdict === SIGNALS_OBJECTIVE_VERDICTS.VIOLATION) counts.violations += 1;
  else if (verdict === SIGNALS_OBJECTIVE_VERDICTS.COMPLIANT) counts.compliant += 1;
  else if (verdict === SIGNALS_OBJECTIVE_VERDICTS.TRAFFIC_STOP) counts.trafficStops += 1;
  else if (verdict === SIGNALS_OBJECTIVE_VERDICTS.BLOCKED_GREEN) counts.blockedGreens += 1;
  else if (verdict === SIGNALS_OBJECTIVE_VERDICTS.EXTERNAL_CONSTRAINT) counts.externalConstraints += 1;
  const { kind, outcome } = episode.opportunity;
  if (kind === OPPORTUNITY_KINDS.RED && outcome === OUTCOME_BY_KIND.RED.success) counts.redHeld += 1;
  if (kind === OPPORTUNITY_KINDS.RED && outcome === OUTCOME_BY_KIND.RED.failure) counts.redCrossed += 1;
  if (kind === OPPORTUNITY_KINDS.STOP && outcome === OUTCOME_BY_KIND.STOP.success) counts.stopLineHeld += 1;
  if (kind === OPPORTUNITY_KINDS.STOP && outcome === OUTCOME_BY_KIND.STOP.failure) counts.stopLineCrossed += 1;
  if (kind === OPPORTUNITY_KINDS.GREEN && outcome === OUTCOME_BY_KIND.GREEN.success) counts.greenReleased += 1;
  if (kind === OPPORTUNITY_KINDS.GREEN && outcome === OUTCOME_BY_KIND.GREEN.failure) counts.greenMissed += 1;
}

/**
 * Evaluate the STOP and signals mission objective. Pure and deterministic;
 * never mutates input.
 */
export function evaluateSignalsObjective(input) {
  const inspected = validateInputRecord(input, INPUT_KEYS, SIGNALS_OBJECTIVE_REFUSAL_REASONS);
  if (!inspected.ok) return refuse(inspected.reason, inspected.field);
  const fields = inspected.fields;
  if (!fields.has('episodes')) {
    return refuse(SIGNALS_OBJECTIVE_REFUSAL_REASONS.MISSING_EPISODES, 'episodes');
  }
  const rawEpisodes = fields.get('episodes');
  if (!Array.isArray(rawEpisodes)) {
    return refuse(SIGNALS_OBJECTIVE_REFUSAL_REASONS.INVALID_FIELD, 'episodes');
  }
  if (rawEpisodes.length > SIGNALS_OBJECTIVE_LIMITS.maxEpisodes) {
    return refuse(SIGNALS_OBJECTIVE_REFUSAL_REASONS.EPISODE_LIMIT, 'episodes');
  }
  const estimatorsResult = parseEstimators(fields.has('estimators') ? fields.get('estimators') : undefined);
  if (!estimatorsResult.ok) return refuse(estimatorsResult.reason, estimatorsResult.field);
  const estimators = estimatorsResult.estimators;

  const seenKeys = new Set();
  const stopOpportunityIds = new Set();
  const episodes = [];
  for (let index = 0; index < rawEpisodes.length; index += 1) {
    const parsed = parseEpisode(rawEpisodes[index], `episodes[${index}]`, index, seenKeys, stopOpportunityIds);
    if (!parsed.ok) return refuse(parsed.reason, parsed.field);
    episodes.push(parsed.episode);
  }
  const fullStopsResult = parseFullStops(
    fields.has('fullStops') ? fields.get('fullStops') : undefined,
    stopOpportunityIds,
  );
  if (!fullStopsResult.ok) return refuse(fullStopsResult.reason, fullStopsResult.field);
  const fullStops = fullStopsResult.fullStops;

  const counts = emptyCounts();
  const verdicts = [];
  const violations = [];
  const validatedOpportunities = [];
  const greenReactions = {
    samples: 0,
    includedSamples: 0,
    excludedBlockedGreen: 0,
    ticksTotal: 0,
    secondsTotal: 0,
  };
  const failureReasonsSet = new Set();
  const consequenceMap = {};
  const estimatorCoverage = {
    red_stop_probability: {
      eligibleEpisodes: 0,
      excludedExternalConstraint: 0,
      excludedOther: 0,
      violations: 0,
    },
    stop_full_probability: {
      eligibleEpisodes: 0,
      excludedExternalConstraint: 0,
      excludedOther: 0,
      trafficStopsExcluded: 0,
      violations: 0,
    },
    green_start_delay: {
      includedReactionSamples: 0,
      blockedGreenExcluded: 0,
      ticksTotal: 0,
      secondsTotal: 0,
    },
  };

  // First classify every episode to know which estimator values are required.
  const prepared = [];
  for (const episode of episodes) {
    const reaction = evaluateReaction(episode);
    if (reaction.invalid) return refuse(reaction.invalid, 'episodes.reaction');
    const classification = classifyEpisode(episode);
    prepared.push({ episode, reaction, classification });
    if (classification.verdict === SIGNALS_OBJECTIVE_VERDICTS.VIOLATION) {
      if (!classification.estimatorEligible) {
        return refuse(
          SIGNALS_OBJECTIVE_REFUSAL_REASONS.VIOLATION_NOT_ESTIMATOR_ELIGIBLE,
          `episodes[${episode.index}]`,
          { opportunityId: episode.opportunity.opportunityId },
        );
      }
      const estimatorKey = classification.violationExplanation === SIGNALS_OBJECTIVE_EXPLANATIONS.RED_CROSSED
        ? SIGNALS_OBJECTIVE_ESTIMATOR_LINKS.RED_CROSSED
        : SIGNALS_OBJECTIVE_ESTIMATOR_LINKS.STOP_LINE_CROSSED;
      if (estimators[estimatorKey] === null) {
        return refuse(
          SIGNALS_OBJECTIVE_REFUSAL_REASONS.MISSING_ESTIMATOR_VALUE,
          `estimators.${estimatorKey}`,
          { estimatorKey, opportunityId: episode.opportunity.opportunityId },
        );
      }
    }
  }

  for (const { episode, reaction, classification } of prepared) {
    const { opportunity, window, stopCause, source, blockedGreen } = episode;
    incrementCount(counts, episode, classification.verdict);
    let consequence = null;
    if (classification.verdict === SIGNALS_OBJECTIVE_VERDICTS.VIOLATION) {
      const explanation = classification.violationExplanation;
      const estimatorKey = explanation === SIGNALS_OBJECTIVE_EXPLANATIONS.RED_CROSSED
        ? SIGNALS_OBJECTIVE_ESTIMATOR_LINKS.RED_CROSSED
        : SIGNALS_OBJECTIVE_ESTIMATOR_LINKS.STOP_LINE_CROSSED;
      const estimator = estimators[estimatorKey];
      consequence = {
        type: explanation,
        estimatorKey,
        estimatorValue: estimator.estimatorValue,
        estimatorStatus: estimator.estimatorStatus,
        recalculated: false,
        profilePublished: false,
        profileWrites: 0,
        learningJobs: 0,
        xpWrites: 0,
        opportunityId: opportunity.opportunityId,
        occurrence: opportunity.occurrence,
        outcome: opportunity.outcome,
      };
      consequenceMap[estimatorKey] = {
        estimatorKey,
        estimatorValue: estimator.estimatorValue,
        estimatorStatus: estimator.estimatorStatus,
        recalculated: false,
        profilePublished: false,
        profileWrites: 0,
        learningJobs: 0,
        xpWrites: 0,
      };
      violations.push({
        opportunityId: opportunity.opportunityId,
        occurrence: opportunity.occurrence,
        kind: opportunity.kind,
        outcome: opportunity.outcome,
        verdict: classification.verdict,
        explanation,
        consequence,
      });
      failureReasonsSet.add(explanation);
    }
    if (opportunity.kind === OPPORTUNITY_KINDS.RED) {
      const slot = estimatorCoverage.red_stop_probability;
      if (window.class === ELIGIBILITY_CLASSES.ELIGIBLE && window.label === 'FREE_TRAFFIC') {
        slot.eligibleEpisodes += 1;
        if (classification.verdict === SIGNALS_OBJECTIVE_VERDICTS.VIOLATION) slot.violations += 1;
      } else if (window.class === ELIGIBILITY_CLASSES.EXTERNAL_CONSTRAINT) {
        slot.excludedExternalConstraint += 1;
      } else {
        slot.excludedOther += 1;
      }
    }
    if (opportunity.kind === OPPORTUNITY_KINDS.STOP) {
      const slot = estimatorCoverage.stop_full_probability;
      if (TRAFFIC_STOP_CAUSES.has(stopCause)) {
        slot.trafficStopsExcluded += 1;
        slot.excludedExternalConstraint += 1;
      } else if (window.class === ELIGIBILITY_CLASSES.ELIGIBLE && window.label === 'FREE_TRAFFIC') {
        slot.eligibleEpisodes += 1;
        if (classification.verdict === SIGNALS_OBJECTIVE_VERDICTS.VIOLATION) slot.violations += 1;
      } else if (window.class === ELIGIBILITY_CLASSES.EXTERNAL_CONSTRAINT) {
        slot.excludedExternalConstraint += 1;
      } else {
        slot.excludedOther += 1;
      }
    }
    if (reaction.accepted) {
      greenReactions.samples += 1;
      if (opportunity.kind === OPPORTUNITY_KINDS.GREEN && reaction.includedInGreenStartDelay) {
        greenReactions.includedSamples += 1;
        greenReactions.ticksTotal += reaction.durationTicks ?? 0;
        greenReactions.secondsTotal += reaction.durationSeconds ?? 0;
        estimatorCoverage.green_start_delay.includedReactionSamples += 1;
        estimatorCoverage.green_start_delay.ticksTotal += reaction.durationTicks ?? 0;
        estimatorCoverage.green_start_delay.secondsTotal += reaction.durationSeconds ?? 0;
      }
    }
    if (blockedGreen) {
      greenReactions.excludedBlockedGreen += 1;
      estimatorCoverage.green_start_delay.blockedGreenExcluded += 1;
    }
    const verdict = {
      opportunityId: opportunity.opportunityId,
      occurrence: opportunity.occurrence,
      kind: opportunity.kind,
      outcome: opportunity.outcome,
      verdict: classification.verdict,
      explanation: classification.explanation,
      stopCause,
      source,
      window: {
        label: window.label,
        class: window.class,
        cause: window.cause,
      },
      outcomeCertainFailure: opportunity.outcomeSuccess === false,
      entersEstimator: classification.entersEstimator,
      reaction,
      consequence,
    };
    verdicts.push(verdict);
    validatedOpportunities.push({
      opportunityId: opportunity.opportunityId,
      occurrence: opportunity.occurrence,
      kind: opportunity.kind,
      outcome: opportunity.outcome,
      verdict: classification.verdict,
      explanation: classification.explanation,
      label: window.label,
      class: window.class,
      cause: window.cause,
    });
  }

  const fullStopRecords = fullStops.map((fullStop) => ({
    ...fullStop,
    includedInObjective: fullStop.qualifies,
  }));
  const qualifyingFullStops = fullStopRecords.filter((fullStop) => fullStop.qualifies);
  counts.fullStops = fullStopRecords.length;
  counts.qualifyingFullStops = qualifyingFullStops.length;
  counts.shortFullStops = fullStopRecords.length - qualifyingFullStops.length;
  const observationLinks = fullStopRecords.map((fullStop) => makeObservationLink(
    MISSION_OBSERVATION_EVENT_TYPES.FULL_STOP,
    {
      eventId: fullStop.eventId,
      tick: fullStop.tick,
      opportunityId: fullStop.opportunityId,
      stopLineId: fullStop.stopLineId,
      durationS: fullStop.durationS,
      dwellTicks: fullStop.dwellTicks,
      qualifies: fullStop.qualifies,
    },
  ));
  const failureReasons = [
    SIGNALS_OBJECTIVE_EXPLANATIONS.RED_CROSSED,
    SIGNALS_OBJECTIVE_EXPLANATIONS.STOP_LINE_CROSSED,
  ].filter((reason) => failureReasonsSet.has(reason));

  let state;
  let reason = null;
  if (violations.length > 0) {
    state = SIGNALS_OBJECTIVE_STATES.FAILED;
    reason = 'VIOLATION';
  } else if (qualifyingFullStops.length < SIGNALS_OBJECTIVE_DEFAULTS.minimumFullStops) {
    state = SIGNALS_OBJECTIVE_STATES.INSUFFICIENT_FULL_STOPS;
    reason = 'INSUFFICIENT_FULL_STOPS';
  } else {
    state = SIGNALS_OBJECTIVE_STATES.PASSED;
  }
  const gate = state === SIGNALS_OBJECTIVE_STATES.PASSED ? 'PROGRESS' : 'NO_PROGRESS';

  return deepFreeze({
    schema: SIGNALS_OBJECTIVE_SCHEMA,
    schemaVersion: 1,
    version: MISSION_EVALUATORS_VERSION,
    ...readOnlyFields(),
    ok: true,
    state,
    reason,
    failureReasons,
    gate,
    gateReason: gate === 'PROGRESS' ? null : reason,
    minimumFullStops: SIGNALS_OBJECTIVE_DEFAULTS.minimumFullStops,
    minimumStopDwellSeconds: SIGNALS_OBJECTIVE_DEFAULTS.minimumStopDwellSeconds,
    toleranceSeconds: SIGNALS_OBJECTIVE_DEFAULTS.toleranceSeconds,
    counts,
    verdicts,
    violations,
    fullStops: fullStopRecords,
    qualifyingFullStopEventIds: qualifyingFullStops.map((fullStop) => fullStop.eventId),
    validatedOpportunities,
    observationLinks,
    signalConsequences: consequenceMap,
    estimatorCoverage,
    greenReactions,
  });
}

/** Pure mission gate helper: only a real `PASSED` result returns `PROGRESS`. */
export function signalsObjectiveGate(result) {
  if (result === null || typeof result !== 'object') {
    return deepFreeze({ gate: 'NO_PROGRESS', reason: 'INVALID_RESULT', completed: false });
  }
  const completed = result.ok === true
    && result.schema === SIGNALS_OBJECTIVE_SCHEMA
    && result.state === SIGNALS_OBJECTIVE_STATES.PASSED
    && result.counts
    && result.counts.violations === 0
    && result.counts.qualifyingFullStops >= SIGNALS_OBJECTIVE_DEFAULTS.minimumFullStops;
  return deepFreeze({
    gate: completed ? 'PROGRESS' : 'NO_PROGRESS',
    reason: completed ? null : (result.reason ?? result.state ?? 'NOT_PASSED'),
    completed,
  });
}
