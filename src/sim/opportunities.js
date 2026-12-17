/**
 * Opportunity registry, cumulative denominators, eligibility windows and
 * reaction-time observability (PBI 292).
 *
 * Invariants: pure CPU ES module with no DOM, renderer, audio, wall clock,
 * timer, network, `Math.random` or per-tick JSON. Everything is stamped with
 * the authoritative fixed 120 Hz tick; durations convert as `ticks / 120`.
 * Opportunity kinds, outcomes, states and truncation reasons are closed; the
 * five kinds are STOP, RED, GREEN, YIELD and LANE_CHANGE (YELLOW is never a
 * kind). Identity is derived deterministically from kind, sessionId,
 * worldEpoch, vehicleId, incarnation, stimulus identity and a monotonic
 * per-registry occurrence ordinal; observation ticks, frame counts, cadence and
 * producer-internal ids never enter it. One physical occurrence is one record:
 * repeated observations update cadence-visible fields only, at most one outcome
 * attaches to a record, opposing conclusions increment `contradictionTotal`
 * without overwriting the first, and truncated records never become outcomes.
 * Cumulative denominators (`total = certain + incomplete + entered`,
 * `certain = success + failure`) survive retirement and disposal.
 *
 * Eligibility windows latch one label/class per opportunity with the closed
 * precedence `FOCUS_LOST > PAUSE > MANUAL_SEGMENT > AUTO_SEGMENT > IMPACT >
 * NOT_OBSERVABLE > MECHANICAL_LIMIT > BLOCKED_GREEN > LEADER > FREE_TRAFFIC`;
 * once constrained, excluded or not observable a window never drifts back to
 * eligible. Observability requires either a controlled-fixture declaration or
 * a conservative camera vertical-half-FOV cone check plus `occluded: false`; it
 * is never fabricated. Reaction windows open only when the stimulus is
 * observable and the window is eligible; accepted responses record integer
 * ticks and seconds, duplicate/before-open/ineligible attempts are refused with
 * closed reasons and contribute no reaction time.
 *
 * Bounds (see Docs/TELEMETRY.md): opportunity registry default 4096 records
 * (32..7168), 192 B dense + 2048 code units identity (4288 B ceiling per
 * record, ~16.75 MiB default / ~29.3 MiB max), up to 8 segment rollovers per
 * opportunity and up to 4 related ids. Eligibility windows default 4096 records
 * (32..7168), 128 B dense + 1024 code units identity (2176 B ceiling per record,
 * ~8.5 MiB default / ~14.9 MiB max). Registry admission is explicit: terminal
 * records retire oldest-first, live ENTERED records are never evicted, and a
 * capacity refusal increments `rejectedTotal`. Window retention retires the
 * oldest retained window first; cumulative label/reaction counters survive
 * retirement.
 *
 * Contract: `createOpportunityRegistry(options)` owns opportunity admission,
 * observation, resolution, truncation, segment rollover, denominators, stats,
 * read model, disposal and snapshot copies. `createEligibilityWindows(options)`
 * owns monotone eligibility labels/causes, observability classification,
 * reaction windows/responses and eligibility denominators. Pure helpers export
 * deterministic identity, outcome classification, stimulus validation,
 * observability evaluation, cause resolution, identity matching and the
 * combined read-model builder; every read result is deeply frozen and bounded.
 */

import { TICK_HZ, FIXED_DT } from './events.js';
import { ELIGIBILITY_CLASSES, ELIGIBILITY_LABELS } from './telemetry.js';

export { ELIGIBILITY_CLASSES, ELIGIBILITY_LABELS };

export const OPPORTUNITIES_VERSION = '292-opportunities-v1';
export const OPPORTUNITIES_SCHEMA_VERSION = 1;
export const OPPORTUNITIES_UNITS = 'SI';
export const OPPORTUNITIES_TICK_HZ = TICK_HZ;
export const OPPORTUNITIES_FIXED_DT = FIXED_DT;

/* -------------------------------------------------------------------------- */
/* Closed vocabularies and bounds                                             */
/* -------------------------------------------------------------------------- */

export const OPPORTUNITY_KINDS = Object.freeze({
  STOP: 'STOP',
  RED: 'RED',
  GREEN: 'GREEN',
  YIELD: 'YIELD',
  LANE_CHANGE: 'LANE_CHANGE',
});
const KIND_VALUES = Object.freeze(Object.values(OPPORTUNITY_KINDS));
const KIND_SET = new Set(KIND_VALUES);

export const OPPORTUNITY_OUTCOMES = Object.freeze({
  STOPPED: 'STOPPED',
  CROSSED_WITHOUT_STOP: 'CROSSED_WITHOUT_STOP',
  HELD: 'HELD',
  CROSSED: 'CROSSED',
  RELEASED: 'RELEASED',
  MISSED: 'MISSED',
  YIELDED: 'YIELDED',
  PROCEEDED: 'PROCEEDED',
  COMPLETED: 'COMPLETED',
  ABORTED: 'ABORTED',
});
const OUTCOME_VALUES = Object.freeze(Object.values(OPPORTUNITY_OUTCOMES));
const OUTCOME_SET = new Set(OUTCOME_VALUES);

export const OUTCOME_BY_KIND = Object.freeze({
  STOP: Object.freeze({
    success: 'STOPPED',
    failure: 'CROSSED_WITHOUT_STOP',
    outcomes: Object.freeze(['STOPPED', 'CROSSED_WITHOUT_STOP']),
  }),
  RED: Object.freeze({
    success: 'HELD',
    failure: 'CROSSED',
    outcomes: Object.freeze(['HELD', 'CROSSED']),
  }),
  GREEN: Object.freeze({
    success: 'RELEASED',
    failure: 'MISSED',
    outcomes: Object.freeze(['RELEASED', 'MISSED']),
  }),
  YIELD: Object.freeze({
    success: 'YIELDED',
    failure: 'PROCEEDED',
    outcomes: Object.freeze(['YIELDED', 'PROCEEDED']),
  }),
  LANE_CHANGE: Object.freeze({
    success: 'COMPLETED',
    failure: 'ABORTED',
    outcomes: Object.freeze(['COMPLETED', 'ABORTED']),
  }),
});

export const OUTCOME_CLASSIFICATION = Object.freeze({
  STOPPED: Object.freeze({ kind: 'STOP', success: true, violation: false }),
  CROSSED_WITHOUT_STOP: Object.freeze({ kind: 'STOP', success: false, violation: true }),
  HELD: Object.freeze({ kind: 'RED', success: true, violation: false }),
  CROSSED: Object.freeze({ kind: 'RED', success: false, violation: true }),
  RELEASED: Object.freeze({ kind: 'GREEN', success: true, violation: false }),
  MISSED: Object.freeze({ kind: 'GREEN', success: false, violation: false }),
  YIELDED: Object.freeze({ kind: 'YIELD', success: true, violation: false }),
  PROCEEDED: Object.freeze({ kind: 'YIELD', success: false, violation: true }),
  COMPLETED: Object.freeze({ kind: 'LANE_CHANGE', success: true, violation: false }),
  ABORTED: Object.freeze({ kind: 'LANE_CHANGE', success: false, violation: false }),
});

export const OPPORTUNITY_STATES = Object.freeze({
  ENTERED: 'ENTERED',
  RESOLVED: 'RESOLVED',
  TRUNCATED: 'TRUNCATED',
});

export const OPPORTUNITY_TRUNCATION_REASONS = Object.freeze({
  SUPERSEDED: 'SUPERSEDED',
  SEGMENT_CLOSED: 'SEGMENT_CLOSED',
  OBSERVATION_LOST: 'OBSERVATION_LOST',
  SUSPENDED: 'SUSPENDED',
  DISPOSED: 'DISPOSED',
});
const TRUNCATION_REASON_VALUES = Object.freeze(Object.values(OPPORTUNITY_TRUNCATION_REASONS));
const CALLER_TRUNCATION_REASONS = Object.freeze([
  OPPORTUNITY_TRUNCATION_REASONS.SUPERSEDED,
  OPPORTUNITY_TRUNCATION_REASONS.SEGMENT_CLOSED,
  OPPORTUNITY_TRUNCATION_REASONS.OBSERVATION_LOST,
  OPPORTUNITY_TRUNCATION_REASONS.SUSPENDED,
]);

export const OPPORTUNITY_LIMITS = Object.freeze({
  defaultMaxOpportunities: 4096,
  minMaxOpportunities: 32,
  maxMaxOpportunities: 7168,
  denseRecordBytes: 192,
  identityCodeUnits: 2048,
  derivedRecordCeilingBytes: 4288,
  defaultCeilingBytes: 4096 * 4288,
  maxCeilingBytes: 7168 * 4288,
  budgetBytes: 32 * 1024 * 1024,
  segmentsPerOpportunity: 8,
  maxRelatedIds: 4,
});

export const OPPORTUNITY_REASONS = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_KIND: 'INVALID_KIND',
  INVALID_OUTCOME: 'INVALID_OUTCOME',
  OUTCOME_KIND_MISMATCH: 'OUTCOME_KIND_MISMATCH',
  INVALID_IDENTITY: 'INVALID_IDENTITY',
  INVALID_TICK: 'INVALID_TICK',
  INVALID_INCARNATION: 'INVALID_INCARNATION',
  INVALID_WORLD_EPOCH: 'INVALID_WORLD_EPOCH',
  INVALID_SEGMENT: 'INVALID_SEGMENT',
  INVALID_RELATED_IDS: 'INVALID_RELATED_IDS',
  DUPLICATE_RELATED_ID: 'DUPLICATE_RELATED_ID',
  RELATED_ID_LIMIT: 'RELATED_ID_LIMIT',
  IDENTITY_LIMIT: 'IDENTITY_LIMIT',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_TRUNCATION_REASON: 'INVALID_TRUNCATION_REASON',
  OPPORTUNITY_LIMIT: 'OPPORTUNITY_LIMIT',
  OPPORTUNITY_NOT_FOUND: 'OPPORTUNITY_NOT_FOUND',
  OPPORTUNITY_TERMINAL: 'OPPORTUNITY_TERMINAL',
  OUTCOME_CONTRADICTION: 'OUTCOME_CONTRADICTION',
  TICK_ORDER: 'TICK_ORDER',
  SEGMENT_MISMATCH: 'SEGMENT_MISMATCH',
  DISPOSED: 'DISPOSED',
});

/** Precedence order from most restrictive to least restrictive (TELEMETRY.md). */
export const ELIGIBILITY_PRECEDENCE = Object.freeze([
  'FOCUS_LOST',
  'PAUSE',
  'MANUAL_SEGMENT',
  'AUTO_SEGMENT',
  'IMPACT',
  'NOT_OBSERVABLE',
  'MECHANICAL_LIMIT',
  'BLOCKED_GREEN',
  'LEADER',
  'FREE_TRAFFIC',
]);
const PRECEDENCE_INDEX = new Map(ELIGIBILITY_PRECEDENCE.map((label, index) => [label, index]));

const CAUSES_BY_LABEL = Object.freeze({
  FOCUS_LOST: Object.freeze(['FOCUS_LOST']),
  PAUSE: Object.freeze(['PAUSE']),
  MANUAL_SEGMENT: Object.freeze(['MANUAL_SEGMENT']),
  AUTO_SEGMENT: Object.freeze(['AUTO_SEGMENT']),
  IMPACT: Object.freeze(['COLLISION', 'DAMAGE_LIMIT', 'RECOVERY']),
  NOT_OBSERVABLE: Object.freeze([
    'NOT_OBSERVABLE', 'OCCLUDED', 'OUTSIDE_FOV', 'NO_CONTROLLED_FIXTURE',
  ]),
  MECHANICAL_LIMIT: Object.freeze(['CAPABILITY_EXCEEDED']),
  BLOCKED_GREEN: Object.freeze(['GREEN_EXIT_BLOCKED']),
  LEADER: Object.freeze(['QUEUE_STANDSTILL', 'LEADER_HEADWAY']),
  FREE_TRAFFIC: Object.freeze(['NO_CONSTRAINT']),
});

const CAUSE_LABELS_BUILDER = {};
const CAUSE_PRECEDENCE_BUILDER = [];
for (const label of ELIGIBILITY_PRECEDENCE) {
  for (const cause of CAUSES_BY_LABEL[label]) {
    CAUSE_LABELS_BUILDER[cause] = label;
    CAUSE_PRECEDENCE_BUILDER.push(cause);
  }
}

/** Closed cause tokens mapped to their single eligibility label. */
export const ELIGIBILITY_CAUSE_LABELS = Object.freeze(CAUSE_LABELS_BUILDER);
export const ELIGIBILITY_CAUSE_PRECEDENCE = Object.freeze(CAUSE_PRECEDENCE_BUILDER);
const CAUSE_INDEX = new Map(ELIGIBILITY_CAUSE_PRECEDENCE.map((cause, index) => [cause, index]));

export const OBSERVABILITY_DECLARATIONS = Object.freeze({
  CONTROLLED_FIXTURE: 'CONTROLLED_FIXTURE',
  CAMERA_CONE: 'CAMERA_CONE',
  NONE: 'NONE',
});

export const OBSERVABILITY_REASONS = Object.freeze({
  CONTROLLED_FIXTURE: 'CONTROLLED_FIXTURE',
  CAMERA_CONE_CLEAR: 'CAMERA_CONE_CLEAR',
  OCCLUDED: 'OCCLUDED',
  OCCLUSION_UNKNOWN: 'OCCLUSION_UNKNOWN',
  OUTSIDE_VIEW_CONE: 'OUTSIDE_VIEW_CONE',
  CAMERA_CONE_UNKNOWN: 'CAMERA_CONE_UNKNOWN',
});

export const WINDOW_LIMITS = Object.freeze({
  defaultMaxWindows: 4096,
  minMaxWindows: 32,
  maxMaxWindows: 7168,
  denseRecordBytes: 128,
  identityCodeUnits: 1024,
  derivedRecordCeilingBytes: 2176,
  defaultCeilingBytes: 4096 * 2176,
  maxCeilingBytes: 7168 * 2176,
  budgetBytes: 32 * 1024 * 1024,
  maxCauses: 16,
});

export const ELIGIBILITY_REASONS = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_KIND: 'INVALID_KIND',
  INVALID_IDENTITY: 'INVALID_IDENTITY',
  INVALID_TICK: 'INVALID_TICK',
  TICK_ORDER: 'TICK_ORDER',
  INVALID_INCARNATION: 'INVALID_INCARNATION',
  INVALID_WORLD_EPOCH: 'INVALID_WORLD_EPOCH',
  INVALID_SEGMENT_MODE: 'INVALID_SEGMENT_MODE',
  INVALID_LEARNING_ELIGIBILITY: 'INVALID_LEARNING_ELIGIBILITY',
  INVALID_SEGMENT_ELIGIBILITY: 'INVALID_SEGMENT_ELIGIBILITY',
  INVALID_CAUSE: 'INVALID_CAUSE',
  DUPLICATE_CAUSE: 'DUPLICATE_CAUSE',
  CAUSE_LIMIT: 'CAUSE_LIMIT',
  INVALID_OBSERVABILITY: 'INVALID_OBSERVABILITY',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  IDENTITY_LIMIT: 'IDENTITY_LIMIT',
  WINDOW_IDENTITY_MISMATCH: 'WINDOW_IDENTITY_MISMATCH',
  WINDOW_NOT_FOUND: 'WINDOW_NOT_FOUND',
  IDENTITY_MISMATCH: 'IDENTITY_MISMATCH',
  DISPOSED: 'DISPOSED',
});

export const REACTION_REFUSAL_REASONS = Object.freeze({
  NOT_OBSERVABLE: 'NOT_OBSERVABLE',
  SEGMENT_EXCLUDED: 'SEGMENT_EXCLUDED',
  EXTERNAL_CONSTRAINT: 'EXTERNAL_CONSTRAINT',
  NO_REACTION_WINDOW: 'NO_REACTION_WINDOW',
  RESPONSE_BEFORE_OPEN: 'RESPONSE_BEFORE_OPEN',
  REACTION_ALREADY_RECORDED: 'REACTION_ALREADY_RECORDED',
  WINDOW_NOT_FOUND: 'WINDOW_NOT_FOUND',
  INVALID_RESPONSE: 'INVALID_RESPONSE',
  DISPOSED: 'DISPOSED',
});

export const AVAILABILITY_STATES = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  UNAVAILABLE: 'UNAVAILABLE',
});

export const READ_MODEL_UNAVAILABLE_REASONS = Object.freeze({
  NO_CERTAIN_OPPORTUNITIES: 'NO_CERTAIN_OPPORTUNITIES',
  NO_ELIGIBLE_CERTAIN_OPPORTUNITIES: 'NO_ELIGIBLE_CERTAIN_OPPORTUNITIES',
  NO_REACTION_SAMPLES: 'NO_REACTION_SAMPLES',
  NO_ELIGIBILITY_WINDOWS: 'NO_ELIGIBILITY_WINDOWS',
});

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SEGMENT_MODES = Object.freeze(['AUTO', 'MANUAL', 'LEARNING']);
const SEGMENT_MODE_SET = new Set(SEGMENT_MODES);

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

function refuse(reason, extras) {
  const out = { ok: false, reason };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return Object.freeze(out);
}

function allow(extras) {
  const out = { ok: true, reason: null };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return Object.freeze(out);
}

function makeConfigError(message, reason, Type = TypeError) {
  const error = new Type(`${message} (${reason})`);
  error.reason = reason;
  return error;
}

function zeroMap(values) {
  const out = {};
  for (const value of values) out[value] = 0;
  return out;
}

function copyCountMap(source, values) {
  const out = {};
  for (const value of values) out[value] = source[value];
  return out;
}

function fnv1a64Hex(text) {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/* -------------------------------------------------------------------------- */
/* Pure stimulus / identity / outcome helpers                                 */
/* -------------------------------------------------------------------------- */

const STIMULUS_FIELDS_BY_KIND = Object.freeze({
  STOP: Object.freeze(['stopLineId']),
  RED: Object.freeze(['signalId', 'intersectionId', 'movementId', 'phaseStartedTick']),
  GREEN: Object.freeze(['signalId', 'intersectionId', 'movementId', 'phaseStartedTick']),
  YIELD: Object.freeze(['relatedIds']),
  LANE_CHANGE: Object.freeze(['relatedIds']),
});
const ALL_STIMULUS_FIELDS = Object.freeze([
  'stopLineId', 'signalId', 'intersectionId', 'movementId', 'phaseStartedTick', 'relatedIds',
]);
const ALL_STIMULUS_FIELD_SET = new Set(ALL_STIMULUS_FIELDS);

function requiredStimulusId(fields, name, reasons) {
  if (!fields.has(name)) {
    return { ok: false, reason: reasons.MISSING_FIELD, field: name };
  }
  const value = fields.get(name);
  if (!isBoundedId(value, OPPORTUNITY_LIMITS.identityCodeUnits)) {
    return { ok: false, reason: reasons.INVALID_IDENTITY, field: name };
  }
  return { ok: true, value };
}

function normalizeStimulusFromFields(kind, fields, allowedNames, reasons) {
  for (const name of allowedNames) {
    if (!fields.has(name)) {
      return { ok: false, reason: reasons.MISSING_FIELD, field: name };
    }
  }
  if (kind === OPPORTUNITY_KINDS.STOP) {
    const checked = requiredStimulusId(fields, 'stopLineId', reasons);
    if (!checked.ok) return checked;
    return {
      ok: true,
      stimulus: deepFreeze({ stopLineId: checked.value }),
      canonicalKey: checked.value,
      codeUnits: checked.value.length,
    };
  }
  if (kind === OPPORTUNITY_KINDS.RED || kind === OPPORTUNITY_KINDS.GREEN) {
    const ids = {};
    let units = 0;
    for (const name of ['signalId', 'intersectionId', 'movementId']) {
      const checked = requiredStimulusId(fields, name, reasons);
      if (!checked.ok) return checked;
      ids[name] = checked.value;
      units += checked.value.length;
    }
    const phaseStartedTick = fields.get('phaseStartedTick');
    if (!isNonNegativeSafeInteger(phaseStartedTick)) {
      return { ok: false, reason: reasons.INVALID_TICK, field: 'phaseStartedTick' };
    }
    const canonicalKey = [
      ids.signalId, ids.intersectionId, ids.movementId, String(phaseStartedTick),
    ].join('\u0000');
    units += String(phaseStartedTick).length;
    return {
      ok: true,
      stimulus: deepFreeze({
        signalId: ids.signalId,
        intersectionId: ids.intersectionId,
        movementId: ids.movementId,
        phaseStartedTick,
      }),
      canonicalKey,
      codeUnits: units,
    };
  }
  // YIELD / LANE_CHANGE
  const rawRelated = fields.get('relatedIds');
  if (!Array.isArray(rawRelated)) {
    return { ok: false, reason: reasons.INVALID_RELATED_IDS, field: 'relatedIds' };
  }
  if (rawRelated.length > OPPORTUNITY_LIMITS.maxRelatedIds) {
    return { ok: false, reason: reasons.RELATED_ID_LIMIT, field: 'relatedIds' };
  }
  if (rawRelated.length === 0) {
    return { ok: false, reason: reasons.INVALID_RELATED_IDS, field: 'relatedIds' };
  }
  const ids = [];
  const seen = new Set();
  let units = 0;
  for (let index = 0; index < rawRelated.length; index += 1) {
    if (!(index in rawRelated)) {
      return { ok: false, reason: reasons.INVALID_RELATED_IDS, field: 'relatedIds' };
    }
    const value = rawRelated[index];
    if (!isBoundedId(value, OPPORTUNITY_LIMITS.identityCodeUnits)) {
      return { ok: false, reason: reasons.INVALID_RELATED_IDS, field: 'relatedIds' };
    }
    if (seen.has(value)) {
      return { ok: false, reason: reasons.DUPLICATE_RELATED_ID, field: 'relatedIds' };
    }
    seen.add(value);
    ids.push(value);
    units += value.length;
  }
  ids.sort(compareCodeUnits);
  return {
    ok: true,
    stimulus: deepFreeze({ relatedIds: Object.freeze(ids) }),
    canonicalKey: ids.join('\u0000'),
    codeUnits: units,
  };
}

/**
 * Validate and normalize one closed stimulus descriptor for a kind. Accepted
 * shapes: STOP `{ stopLineId }`, RED/GREEN `{ signalId, intersectionId,
 * movementId, phaseStartedTick }`, YIELD/LANE_CHANGE `{ relatedIds }` with
 * 1..4 unique bounded ids (sorted canonically). Returns a frozen outcome with
 * the normalized stimulus, canonical key and identity code-unit count.
 */
export function validateOpportunityStimulus(kind, stimulus) {
  if (!KIND_SET.has(kind)) {
    return refuse(OPPORTUNITY_REASONS.INVALID_KIND, { field: 'kind' });
  }
  const inspected = inspectPlainRecord(stimulus, OPPORTUNITY_REASONS);
  if (!inspected.ok) return refuse(inspected.reason, { field: inspected.field ?? null });
  const allowed = STIMULUS_FIELDS_BY_KIND[kind];
  for (const name of inspected.names) {
    if (!allowed.includes(name)) {
      return refuse(OPPORTUNITY_REASONS.UNKNOWN_FIELD, { field: name });
    }
  }
  const normalized = normalizeStimulusFromFields(kind, inspected.fields, allowed, OPPORTUNITY_REASONS);
  if (!normalized.ok) return refuse(normalized.reason, { field: normalized.field ?? null });
  return allow({
    kind,
    stimulus: normalized.stimulus,
    canonicalKey: normalized.canonicalKey,
    codeUnits: normalized.codeUnits,
  });
}

export function validateOutcomeForKind(kind, outcome) {
  if (!KIND_SET.has(kind)) return refuse(OPPORTUNITY_REASONS.INVALID_KIND, { field: 'kind' });
  if (typeof outcome !== 'string' || !OUTCOME_SET.has(outcome)) {
    return refuse(OPPORTUNITY_REASONS.INVALID_OUTCOME, { field: 'outcome' });
  }
  const spec = OUTCOME_BY_KIND[kind];
  if (!spec.outcomes.includes(outcome)) {
    return refuse(OPPORTUNITY_REASONS.OUTCOME_KIND_MISMATCH, {
      field: 'outcome',
      kind,
      outcome,
    });
  }
  const metric = OUTCOME_CLASSIFICATION[outcome];
  return allow({
    kind,
    outcome,
    outcomeClass: metric.success ? 'SUCCESS' : 'FAILURE',
    success: metric.success,
    violation: metric.violation,
  });
}

/** Pure outcome classifier; returns a frozen record or null for unknown tokens. */
export function classifyOutcome(outcome) {
  if (typeof outcome !== 'string' || !OUTCOME_SET.has(outcome)) return null;
  const metric = OUTCOME_CLASSIFICATION[outcome];
  return deepFreeze({
    outcome,
    kind: metric.kind,
    outcomeClass: metric.success ? 'SUCCESS' : 'FAILURE',
    success: metric.success,
    violation: metric.violation,
  });
}

export function isSuccessOutcome(kind, outcome) {
  const spec = OUTCOME_BY_KIND[kind];
  return !!spec && spec.success === outcome;
}

export function isViolationOutcome(outcome) {
  return typeof outcome === 'string'
    && OUTCOME_SET.has(outcome)
    && OUTCOME_CLASSIFICATION[outcome].violation === true;
}

/**
 * Deterministic stable opportunity ID. Input identity carries `kind`,
 * `sessionId`, `worldEpoch`, `vehicleId`, `incarnation` and normalized
 * `stimulus`; `occurrence` is the per-registry monotonic ordinal. Observation
 * ticks, frames, cadence and producer ids are not arguments, and the stimulus
 * component ids are hashed rather than embedded verbatim.
 */
export function deriveOpportunityId(identity, occurrence) {
  if (!isNonNegativeSafeInteger(occurrence)) {
    throw makeConfigError('occurrence must be a non-negative safe integer', OPPORTUNITY_REASONS.INVALID_TICK, RangeError);
  }
  if (identity === null || typeof identity !== 'object' || Array.isArray(identity)) {
    throw makeConfigError('identity is required', OPPORTUNITY_REASONS.INVALID_IDENTITY, TypeError);
  }
  const kind = identity.kind;
  if (!KIND_SET.has(kind)) {
    throw makeConfigError('identity.kind is not a closed opportunity kind', OPPORTUNITY_REASONS.INVALID_KIND, TypeError);
  }
  for (const name of ['sessionId', 'vehicleId']) {
    if (!isBoundedId(identity[name], OPPORTUNITY_LIMITS.identityCodeUnits)) {
      throw makeConfigError(`identity.${name} must be a bounded identifier`, OPPORTUNITY_REASONS.INVALID_IDENTITY, TypeError);
    }
  }
  if (!isNonNegativeSafeInteger(identity.worldEpoch)) {
    throw makeConfigError('identity.worldEpoch must be a non-negative safe integer', OPPORTUNITY_REASONS.INVALID_WORLD_EPOCH, RangeError);
  }
  if (!isNonNegativeSafeInteger(identity.incarnation)) {
    throw makeConfigError('identity.incarnation must be a non-negative safe integer', OPPORTUNITY_REASONS.INVALID_INCARNATION, RangeError);
  }
  const stimulus = validateOpportunityStimulus(kind, identity.stimulus);
  if (!stimulus.ok) {
    throw makeConfigError(`identity.stimulus is invalid (${stimulus.reason})`, stimulus.reason, TypeError);
  }
  const canonical = [
    kind,
    identity.sessionId,
    String(identity.worldEpoch),
    identity.vehicleId,
    String(identity.incarnation),
    stimulus.canonicalKey,
  ].join('\u0000');
  return `opp292-v1:${occurrence.toString(36)}:${fnv1a64Hex(canonical)}`;
}

/* -------------------------------------------------------------------------- */
/* Pure eligibility / observability helpers                                   */
/* -------------------------------------------------------------------------- */

/**
 * Resolve closed cause tokens to the most restrictive eligibility label/class.
 * Empty causes mean no constraint (`FREE_TRAFFIC`/`ELIGIBLE`). Unknown,
 * duplicate or over-limit causes are refused explicitly.
 */
export function resolveEligibilityCauses(causes) {
  if (!Array.isArray(causes)) {
    return refuse(ELIGIBILITY_REASONS.INVALID_CAUSE, { field: 'causes' });
  }
  if (causes.length > WINDOW_LIMITS.maxCauses) {
    return refuse(ELIGIBILITY_REASONS.CAUSE_LIMIT, { field: 'causes' });
  }
  const seen = new Set();
  let bestCause = null;
  let bestIndex = Number.POSITIVE_INFINITY;
  for (let index = 0; index < causes.length; index += 1) {
    if (!(index in causes)) {
      return refuse(ELIGIBILITY_REASONS.INVALID_CAUSE, { field: 'causes' });
    }
    const cause = causes[index];
    if (typeof cause !== 'string' || !Object.prototype.hasOwnProperty.call(ELIGIBILITY_CAUSE_LABELS, cause)) {
      return refuse(ELIGIBILITY_REASONS.INVALID_CAUSE, { field: 'causes', cause: typeof cause === 'string' ? cause : null });
    }
    if (seen.has(cause)) {
      return refuse(ELIGIBILITY_REASONS.DUPLICATE_CAUSE, { field: 'causes', cause });
    }
    seen.add(cause);
    const causeIndex = CAUSE_INDEX.get(cause);
    if (causeIndex < bestIndex) {
      bestIndex = causeIndex;
      bestCause = cause;
    }
  }
  if (bestCause === null) bestCause = 'NO_CONSTRAINT';
  const label = ELIGIBILITY_CAUSE_LABELS[bestCause];
  const entry = ELIGIBILITY_LABELS[label];
  return allow({
    label,
    class: entry.class,
    cause: bestCause,
    precedence: PRECEDENCE_INDEX.get(label),
  });
}

/**
 * Evaluate stimulus observability from explicit caller facts. A controlled
 * fixture declaration is sufficient; otherwise the real camera vertical-FOV
 * half-angle cone check must pass AND the caller's authoritative `occluded`
 * flag must be exactly `false`. Missing occlusion/camera facts are not
 * observable (`NOT_OBSERVABLE`) and never fabricated. Returns a frozen outcome.
 */
export function classifyObservability(input) {
  const invalidBase = {
    observable: false,
    observabilityReason: null,
    declaration: OBSERVABILITY_DECLARATIONS.NONE,
    controlledFixture: false,
    occluded: null,
    cameraVerticalFovRad: null,
    stimulusAngleRad: null,
    halfAngleRad: null,
    insideCone: null,
    cause: null,
  };
  if (input === undefined) input = {};
  const inspected = inspectPlainRecord(input, ELIGIBILITY_REASONS);
  if (!inspected.ok) {
    return refuse(inspected.reason, { field: inspected.field ?? null, ...invalidBase });
  }
  const allowed = Object.freeze([
    'controlledFixture', 'occluded', 'cameraVerticalFovRad', 'stimulusAngleRad',
  ]);
  for (const name of inspected.names) {
    if (!allowed.includes(name)) {
      return refuse(ELIGIBILITY_REASONS.UNKNOWN_FIELD, { field: name, ...invalidBase });
    }
  }
  const fields = inspected.fields;
  let controlledFixture = false;
  if (fields.has('controlledFixture')) {
    const value = fields.get('controlledFixture');
    if (typeof value !== 'boolean') {
      return refuse(ELIGIBILITY_REASONS.INVALID_OBSERVABILITY, { field: 'controlledFixture', ...invalidBase });
    }
    controlledFixture = value;
  }
  let occluded = null;
  if (fields.has('occluded')) {
    const value = fields.get('occluded');
    if (value !== null && typeof value !== 'boolean') {
      return refuse(ELIGIBILITY_REASONS.INVALID_OBSERVABILITY, { field: 'occluded', ...invalidBase });
    }
    occluded = value;
  }
  let cameraVerticalFovRad = null;
  if (fields.has('cameraVerticalFovRad')) {
    const value = fields.get('cameraVerticalFovRad');
    if (value !== null) {
      if (!isFiniteNumber(value) || value <= 0 || value > Math.PI) {
        return refuse(ELIGIBILITY_REASONS.INVALID_OBSERVABILITY, { field: 'cameraVerticalFovRad', ...invalidBase });
      }
      cameraVerticalFovRad = value;
    }
  }
  let stimulusAngleRad = null;
  if (fields.has('stimulusAngleRad')) {
    const value = fields.get('stimulusAngleRad');
    if (value !== null) {
      if (!isFiniteNumber(value) || value < 0) {
        return refuse(ELIGIBILITY_REASONS.INVALID_OBSERVABILITY, { field: 'stimulusAngleRad', ...invalidBase });
      }
      stimulusAngleRad = value;
    }
  }
  const hasConeFacts = cameraVerticalFovRad !== null && stimulusAngleRad !== null;
  const halfAngleRad = cameraVerticalFovRad === null ? null : cameraVerticalFovRad / 2;
  const insideCone = hasConeFacts ? stimulusAngleRad <= halfAngleRad : null;

  let observable = false;
  let observabilityReason;
  let declaration = OBSERVABILITY_DECLARATIONS.NONE;
  let cause = null;
  if (controlledFixture === true) {
    declaration = OBSERVABILITY_DECLARATIONS.CONTROLLED_FIXTURE;
    observable = true;
    observabilityReason = OBSERVABILITY_REASONS.CONTROLLED_FIXTURE;
    cause = null;
  } else {
    if (hasConeFacts) declaration = OBSERVABILITY_DECLARATIONS.CAMERA_CONE;
    if (occluded === true) {
      observabilityReason = OBSERVABILITY_REASONS.OCCLUDED;
      cause = 'OCCLUDED';
    } else if (occluded !== false) {
      observabilityReason = OBSERVABILITY_REASONS.OCCLUSION_UNKNOWN;
      cause = 'NOT_OBSERVABLE';
    } else if (!hasConeFacts) {
      observabilityReason = OBSERVABILITY_REASONS.CAMERA_CONE_UNKNOWN;
      cause = 'NO_CONTROLLED_FIXTURE';
    } else if (insideCone === true) {
      observable = true;
      observabilityReason = OBSERVABILITY_REASONS.CAMERA_CONE_CLEAR;
      cause = null;
    } else {
      observabilityReason = OBSERVABILITY_REASONS.OUTSIDE_VIEW_CONE;
      cause = 'OUTSIDE_FOV';
    }
  }
  return allow({
    observable,
    observabilityReason,
    declaration,
    controlledFixture,
    occluded,
    cameraVerticalFovRad,
    stimulusAngleRad,
    halfAngleRad,
    insideCone,
    cause,
  });
}

function freezeObservability(result) {
  return deepFreeze({
    observable: result.observable,
    reason: result.observabilityReason,
    declaration: result.declaration,
    controlledFixture: result.controlledFixture,
    occluded: result.occluded,
    cameraVerticalFovRad: result.cameraVerticalFovRad,
    stimulusAngleRad: result.stimulusAngleRad,
    halfAngleRad: result.halfAngleRad,
    insideCone: result.insideCone,
  });
}

/** True when a window record currently counts as free-driver eligible behavior. */
export function isEligibleWindow(window) {
  return window !== null
    && typeof window === 'object'
    && window.label === 'FREE_TRAFFIC'
    && window.class === ELIGIBILITY_CLASSES.ELIGIBLE;
}

export function isObservableWindow(window) {
  return window !== null
    && typeof window === 'object'
    && window.label !== 'NOT_OBSERVABLE'
    && window.observability !== undefined
    && window.observability !== null
    && window.observability.observable === true;
}

/** True when a reaction sample is a usable preference evidence sample. */
export function isPreferenceReactionSample(sample) {
  return sample !== null
    && typeof sample === 'object'
    && sample.preferenceUsable === true;
}

/**
 * Verify that an opportunity record and an eligibility window describe the same
 * episode identity (opportunityId, occurrence, kind, session, world epoch,
 * vehicle, incarnation, owning segment). Returns a frozen outcome listing
 * mismatched fields; it never mutates either argument.
 */
export function matchOpportunityWindow(opportunity, window) {
  const fields = [
    'opportunityId', 'occurrence', 'kind', 'sessionId', 'worldEpoch',
    'vehicleId', 'incarnation', 'segmentId',
  ];
  if (opportunity === null || typeof opportunity !== 'object'
    || window === null || typeof window !== 'object') {
    return refuse(ELIGIBILITY_REASONS.IDENTITY_MISMATCH, { fields: Object.freeze(fields) });
  }
  const mismatches = [];
  for (const field of fields) {
    if (opportunity[field] !== window[field]) mismatches.push(field);
  }
  if (mismatches.length > 0) {
    return refuse(ELIGIBILITY_REASONS.IDENTITY_MISMATCH, {
      fields: Object.freeze(mismatches),
    });
  }
  return deepFreeze({ ok: true, reason: null, fields: Object.freeze([]) });
}

/* -------------------------------------------------------------------------- */
/* Opportunity registry                                                       */
/* -------------------------------------------------------------------------- */

const REGISTRY_BASE_FIELDS = Object.freeze([
  'kind', 'tick', 'sessionId', 'worldEpoch', 'vehicleId', 'incarnation',
  'segmentId', 'learningEligible', 'newOccurrence',
]);
const REGISTRY_ALLOWED_FIELDS = Object.freeze([
  ...REGISTRY_BASE_FIELDS,
  ...ALL_STIMULUS_FIELDS,
]);
const REGISTRY_ALLOWED_SET = new Set(REGISTRY_ALLOWED_FIELDS);
const RESOLVE_FIELDS = Object.freeze(['opportunityId', 'occurrence', 'outcome', 'tick']);
const TRUNCATE_FIELDS = Object.freeze(['opportunityId', 'occurrence', 'reason', 'tick']);
const TRUNCATE_OPEN_FIELDS = Object.freeze(['reason', 'tick', 'segmentId']);
const TRUNCATE_SEGMENT_FIELDS = Object.freeze(['segmentId', 'tick']);
const ROLL_SEGMENT_FIELDS = Object.freeze(['opportunityId', 'occurrence', 'segmentId']);
const SIGNAL_SUPERSEDE_FIELDS = Object.freeze([
  'tick', 'sessionId', 'worldEpoch', 'vehicleId', 'incarnation',
  'signalId', 'intersectionId', 'movementId',
]);

function normalizeOpportunityRegistryOptions(options) {
  let maxOpportunities = OPPORTUNITY_LIMITS.defaultMaxOpportunities;
  if (options !== undefined) {
    const inspected = inspectPlainRecord(options, OPPORTUNITY_REASONS);
    if (!inspected.ok) {
      throw makeConfigError('opportunity registry options must be a plain object', inspected.reason, TypeError);
    }
    for (const name of inspected.names) {
      if (name !== 'maxOpportunities') {
        throw makeConfigError(`unknown opportunity registry option "${name}"`, OPPORTUNITY_REASONS.UNKNOWN_FIELD, TypeError);
      }
    }
    if (inspected.fields.has('maxOpportunities')) {
      maxOpportunities = inspected.fields.get('maxOpportunities');
      if (!Number.isSafeInteger(maxOpportunities)
        || maxOpportunities < OPPORTUNITY_LIMITS.minMaxOpportunities
        || maxOpportunities > OPPORTUNITY_LIMITS.maxMaxOpportunities) {
        throw makeConfigError(
          `maxOpportunities must be an integer in ${OPPORTUNITY_LIMITS.minMaxOpportunities}..${OPPORTUNITY_LIMITS.maxMaxOpportunities}`,
          OPPORTUNITY_REASONS.INVALID_OPTIONS,
          RangeError,
        );
      }
    }
  }
  return Object.freeze({ maxOpportunities });
}

function emptyKindCounters() {
  const out = {};
  for (const kind of KIND_VALUES) {
    const spec = OUTCOME_BY_KIND[kind];
    out[kind] = {
      total: 0,
      entered: 0,
      certain: 0,
      success: 0,
      failure: 0,
      incomplete: 0,
      learningEligibleCertain: 0,
      outcomes: zeroMap(spec.outcomes),
      truncations: zeroMap(TRUNCATION_REASON_VALUES),
    };
  }
  return out;
}

function emptyOpportunityCounters() {
  return {
    total: 0,
    entered: 0,
    certain: 0,
    success: 0,
    failure: 0,
    incomplete: 0,
    learningEligibleCertain: 0,
    outcomes: zeroMap(OUTCOME_VALUES),
    byKind: emptyKindCounters(),
    byTruncationReason: zeroMap(TRUNCATION_REASON_VALUES),
    rejectedTotal: 0,
    refusedTotal: 0,
    retiredTotal: 0,
    duplicateResolutionTotal: 0,
    contradictionTotal: 0,
    segmentOverflowTotal: 0,
    observationTotal: 0,
    repeatedObservationTotal: 0,
  };
}

function copyKindCounters(source) {
  const out = {};
  for (const kind of KIND_VALUES) {
    const entry = source[kind];
    out[kind] = {
      total: entry.total,
      entered: entry.entered,
      certain: entry.certain,
      success: entry.success,
      failure: entry.failure,
      incomplete: entry.incomplete,
      learningEligibleCertain: entry.learningEligibleCertain,
      outcomes: copyCountMap(entry.outcomes, OUTCOME_BY_KIND[kind].outcomes),
      truncations: copyCountMap(entry.truncations, TRUNCATION_REASON_VALUES),
    };
  }
  return out;
}

function recordKeyOf(opportunityId, occurrence) {
  return `${opportunityId}\u0000${occurrence}`;
}

function validateObserveOpportunityInput(input) {
  const inspected = inspectPlainRecord(input, OPPORTUNITY_REASONS);
  if (!inspected.ok) return inspected;
  for (const name of inspected.names) {
    if (!REGISTRY_ALLOWED_SET.has(name)) {
      return { ok: false, reason: OPPORTUNITY_REASONS.UNKNOWN_FIELD, field: name };
    }
  }
  const fields = inspected.fields;
  for (const name of [
    'kind', 'tick', 'sessionId', 'worldEpoch', 'vehicleId', 'incarnation',
    'segmentId', 'learningEligible',
  ]) {
    if (!fields.has(name)) {
      return { ok: false, reason: OPPORTUNITY_REASONS.MISSING_FIELD, field: name };
    }
  }
  const kind = fields.get('kind');
  if (typeof kind !== 'string' || !KIND_SET.has(kind)) {
    return { ok: false, reason: OPPORTUNITY_REASONS.INVALID_KIND, field: 'kind' };
  }
  const allowedStimulus = STIMULUS_FIELDS_BY_KIND[kind];
  for (const name of inspected.names) {
    if (ALL_STIMULUS_FIELD_SET.has(name) && !allowedStimulus.includes(name)) {
      return { ok: false, reason: OPPORTUNITY_REASONS.UNKNOWN_FIELD, field: name };
    }
  }
  const tick = fields.get('tick');
  if (!isNonNegativeSafeInteger(tick)) {
    return { ok: false, reason: OPPORTUNITY_REASONS.INVALID_TICK, field: 'tick' };
  }
  const sessionId = fields.get('sessionId');
  if (!isBoundedId(sessionId, OPPORTUNITY_LIMITS.identityCodeUnits)) {
    return { ok: false, reason: OPPORTUNITY_REASONS.INVALID_IDENTITY, field: 'sessionId' };
  }
  const vehicleId = fields.get('vehicleId');
  if (!isBoundedId(vehicleId, OPPORTUNITY_LIMITS.identityCodeUnits)) {
    return { ok: false, reason: OPPORTUNITY_REASONS.INVALID_IDENTITY, field: 'vehicleId' };
  }
  const worldEpoch = fields.get('worldEpoch');
  if (!isNonNegativeSafeInteger(worldEpoch)) {
    return { ok: false, reason: OPPORTUNITY_REASONS.INVALID_WORLD_EPOCH, field: 'worldEpoch' };
  }
  const incarnation = fields.get('incarnation');
  if (!isNonNegativeSafeInteger(incarnation)) {
    return { ok: false, reason: OPPORTUNITY_REASONS.INVALID_INCARNATION, field: 'incarnation' };
  }
  const segmentId = fields.get('segmentId');
  if (!isBoundedId(segmentId, OPPORTUNITY_LIMITS.identityCodeUnits)) {
    return { ok: false, reason: OPPORTUNITY_REASONS.INVALID_SEGMENT, field: 'segmentId' };
  }
  const learningEligible = fields.get('learningEligible');
  if (typeof learningEligible !== 'boolean') {
    return { ok: false, reason: OPPORTUNITY_REASONS.INVALID_FIELD, field: 'learningEligible' };
  }
  let newOccurrence = false;
  if (fields.has('newOccurrence')) {
    newOccurrence = fields.get('newOccurrence');
    if (typeof newOccurrence !== 'boolean') {
      return { ok: false, reason: OPPORTUNITY_REASONS.INVALID_FIELD, field: 'newOccurrence' };
    }
  }
  const stimulus = normalizeStimulusFromFields(kind, fields, allowedStimulus, OPPORTUNITY_REASONS);
  if (!stimulus.ok) {
    return { ok: false, reason: stimulus.reason, field: stimulus.field ?? null };
  }
  const identityCodeUnits = kind.length
    + sessionId.length
    + String(worldEpoch).length
    + vehicleId.length
    + String(incarnation).length
    + segmentId.length
    + stimulus.codeUnits;
  if (identityCodeUnits > OPPORTUNITY_LIMITS.identityCodeUnits) {
    return { ok: false, reason: OPPORTUNITY_REASONS.IDENTITY_LIMIT, field: 'identity' };
  }
  const identityKey = [
    kind,
    sessionId,
    String(worldEpoch),
    vehicleId,
    String(incarnation),
    stimulus.canonicalKey,
  ].join('\u0000');
  let signalScopeKey = null;
  if (kind === OPPORTUNITY_KINDS.RED || kind === OPPORTUNITY_KINDS.GREEN) {
    signalScopeKey = [
      sessionId,
      String(worldEpoch),
      vehicleId,
      String(incarnation),
      stimulus.stimulus.signalId,
      stimulus.stimulus.intersectionId,
      stimulus.stimulus.movementId,
    ].join('\u0000');
  }
  return {
    ok: true,
    normalized: {
      kind,
      tick,
      sessionId,
      worldEpoch,
      vehicleId,
      incarnation,
      segmentId,
      learningEligible,
      newOccurrence,
      stimulus: stimulus.stimulus,
      identityKey,
      signalScopeKey,
      identityCodeUnits,
    },
  };
}

function copyOpportunityRecord(record) {
  return deepFreeze({
    version: OPPORTUNITIES_SCHEMA_VERSION,
    opportunityId: record.opportunityId,
    occurrence: record.occurrence,
    kind: record.kind,
    sessionId: record.sessionId,
    worldEpoch: record.worldEpoch,
    vehicleId: record.vehicleId,
    incarnation: record.incarnation,
    stimulus: { ...record.stimulus },
    segmentId: record.segmentId,
    learningEligible: record.learningEligible,
    segments: record.segments.map((entry) => ({ segmentId: entry.segmentId })),
    state: record.state,
    outcome: record.outcome,
    outcomeClass: record.outcomeClass,
    outcomeSuccess: record.outcomeSuccess,
    outcomeViolation: record.outcomeViolation,
    outcomeTick: record.outcomeTick,
    truncationReason: record.truncationReason,
    truncatedTick: record.truncatedTick,
    openTick: record.openTick,
    firstSeenTick: record.firstSeenTick,
    lastSeenTick: record.lastSeenTick,
    observationCount: record.observationCount,
    identityCodeUnits: record.identityCodeUnits,
    segmentOverflowCount: record.segmentOverflowCount,
  });
}

function ratioMetric(id, unit, numerator, denominator, reason) {
  if (denominator === 0) {
    return deepFreeze({
      id,
      unit,
      state: AVAILABILITY_STATES.UNAVAILABLE,
      value: null,
      sampleSize: 0,
      reason,
    });
  }
  return deepFreeze({
    id,
    unit,
    state: AVAILABILITY_STATES.AVAILABLE,
    value: numerator / denominator,
    sampleSize: denominator,
    reason: null,
  });
}

function meanMetric(id, unit, sum, count, reason) {
  if (count === 0) {
    return deepFreeze({
      id,
      unit,
      state: AVAILABILITY_STATES.UNAVAILABLE,
      value: null,
      sampleSize: 0,
      reason,
    });
  }
  return deepFreeze({
    id,
    unit,
    state: AVAILABILITY_STATES.AVAILABLE,
    value: sum / count,
    sampleSize: count,
    reason: null,
  });
}

function buildOpportunityAvailability(denominators) {
  const byKind = {};
  for (const kind of KIND_VALUES) {
    const entry = denominators.byKind[kind];
    const successCount = entry.success;
    const failureCount = entry.failure;
    byKind[kind] = {
      successRate: ratioMetric(
        `${kind}.successRate`,
        'ratio',
        successCount,
        entry.certain,
        READ_MODEL_UNAVAILABLE_REASONS.NO_CERTAIN_OPPORTUNITIES,
      ),
      failureRate: ratioMetric(
        `${kind}.failureRate`,
        'ratio',
        failureCount,
        entry.certain,
        READ_MODEL_UNAVAILABLE_REASONS.NO_CERTAIN_OPPORTUNITIES,
      ),
    };
  }
  return deepFreeze({ states: AVAILABILITY_STATES, byKind });
}

/**
 * Create the bounded pure opportunity registry. Options accept only
 * `maxOpportunities` (default 4096, integer 32..7168); malformed configuration
 * throws TypeError/RangeError. Runtime operations return frozen outcomes with
 * closed OPPORTUNITY_REASONS codes and never throw on malformed input.
 */
export function createOpportunityRegistry(options) {
  const config = normalizeOpportunityRegistryOptions(options);
  const ceilingBytes = config.maxOpportunities * OPPORTUNITY_LIMITS.derivedRecordCeilingBytes;

  function freshState() {
    return {
      records: new Map(),
      latestByIdentity: new Map(),
      openKeys: new Set(),
      openBySignal: new Map(),
      nextOccurrence: 1,
      retainedResolved: 0,
      retainedTruncated: 0,
      retainedIdentityUnits: 0,
      counters: emptyOpportunityCounters(),
      lastRefusal: null,
      disposed: false,
    };
  }

  let state = freshState();

  function setLastRefusal(operation, reason, extras) {
    state.lastRefusal = deepFreeze({
      operation,
      reason,
      field: extras && extras.field !== undefined ? extras.field : null,
      tick: extras && extras.tick !== undefined ? extras.tick : null,
    });
  }

  function refuseOperation(operation, reason, extras) {
    state.counters.refusedTotal += 1;
    setLastRefusal(operation, reason, extras);
    return refuse(reason, extras);
  }

  function addOpenIndex(record) {
    state.openKeys.add(record.recordKey);
    if (record.signalScopeKey !== null) {
      let set = state.openBySignal.get(record.signalScopeKey);
      if (!set) {
        set = new Set();
        state.openBySignal.set(record.signalScopeKey, set);
      }
      set.add(record.recordKey);
    }
  }

  function removeOpenIndex(record) {
    state.openKeys.delete(record.recordKey);
    if (record.signalScopeKey !== null) {
      const set = state.openBySignal.get(record.signalScopeKey);
      if (set) {
        set.delete(record.recordKey);
        if (set.size === 0) state.openBySignal.delete(record.signalScopeKey);
      }
    }
  }

  function applyTruncationInternal(record, reason, tick) {
    removeOpenIndex(record);
    record.state = OPPORTUNITY_STATES.TRUNCATED;
    record.truncationReason = reason;
    record.truncatedTick = tick;
    record.outcome = null;
    record.outcomeClass = null;
    record.outcomeSuccess = null;
    record.outcomeViolation = null;
    record.outcomeTick = null;
    const counters = state.counters;
    counters.entered -= 1;
    counters.incomplete += 1;
    counters.byTruncationReason[reason] += 1;
    const kindEntry = counters.byKind[record.kind];
    kindEntry.entered -= 1;
    kindEntry.incomplete += 1;
    kindEntry.truncations[reason] += 1;
    state.retainedTruncated += 1;
  }

  function applyResolutionInternal(record, outcome, tick) {
    const metric = OUTCOME_CLASSIFICATION[outcome];
    removeOpenIndex(record);
    record.state = OPPORTUNITY_STATES.RESOLVED;
    record.outcome = outcome;
    record.outcomeClass = metric.success ? 'SUCCESS' : 'FAILURE';
    record.outcomeSuccess = metric.success;
    record.outcomeViolation = metric.violation;
    record.outcomeTick = tick;
    record.truncationReason = null;
    record.truncatedTick = null;
    const counters = state.counters;
    counters.entered -= 1;
    counters.certain += 1;
    if (metric.success) counters.success += 1;
    else counters.failure += 1;
    counters.outcomes[outcome] += 1;
    if (record.learningEligible) counters.learningEligibleCertain += 1;
    const kindEntry = counters.byKind[record.kind];
    kindEntry.entered -= 1;
    kindEntry.certain += 1;
    if (metric.success) kindEntry.success += 1;
    else kindEntry.failure += 1;
    kindEntry.outcomes[outcome] += 1;
    if (record.learningEligible) kindEntry.learningEligibleCertain += 1;
    state.retainedResolved += 1;
  }

  function retireOldestTerminal() {
    for (const [key, record] of state.records) {
      if (record.state === OPPORTUNITY_STATES.ENTERED) continue;
      state.records.delete(key);
      if (state.latestByIdentity.get(record.identityKey) === key) {
        state.latestByIdentity.delete(record.identityKey);
      }
      if (record.state === OPPORTUNITY_STATES.RESOLVED) state.retainedResolved -= 1;
      else state.retainedTruncated -= 1;
      state.retainedIdentityUnits -= record.identityCodeUnits;
      state.counters.retiredTotal += 1;
      return record;
    }
    return null;
  }

  function observe(input) {
    if (state.disposed) return refuse(OPPORTUNITY_REASONS.DISPOSED);
    const validated = validateObserveOpportunityInput(input);
    if (!validated.ok) {
      return refuseOperation('observe', validated.reason, {
        field: validated.field ?? null,
        tick: null,
      });
    }
    const norm = validated.normalized;
    const tick = norm.tick;
    const latestKey = state.latestByIdentity.get(norm.identityKey);
    const latest = latestKey ? state.records.get(latestKey) : null;

    // Repeated observation of the same physical occurrence (open or terminal):
    // cadence-visible fields update; identity/outcome/denominators never change.
    if (!norm.newOccurrence && latest) {
      if (norm.segmentId !== latest.segmentId || norm.learningEligible !== latest.learningEligible) {
        return refuseOperation('observe', OPPORTUNITY_REASONS.SEGMENT_MISMATCH, {
          field: 'segmentId',
          tick,
          opportunityId: latest.opportunityId,
        });
      }
      if (tick < latest.lastSeenTick) {
        return refuseOperation('observe', OPPORTUNITY_REASONS.TICK_ORDER, {
          field: 'tick',
          tick,
          opportunityId: latest.opportunityId,
        });
      }
      latest.observationCount += 1;
      latest.lastSeenTick = tick;
      state.counters.observationTotal += 1;
      state.counters.repeatedObservationTotal += 1;
      return deepFreeze({
        ok: true,
        reason: null,
        created: false,
        repeated: true,
        supersededCount: 0,
        supersededOpportunityIds: Object.freeze([]),
        opportunity: copyOpportunityRecord(latest),
      });
    }

    // New occurrence admission. Validate chronology and supersede targets
    // before any mutation.
    const supersedeKeys = [];
    const supersedeSet = new Set();
    if (norm.newOccurrence && latest && latest.state === OPPORTUNITY_STATES.ENTERED) {
      supersedeKeys.push(latest.recordKey);
      supersedeSet.add(latest.recordKey);
    }
    if (norm.signalScopeKey !== null) {
      const scopeSet = state.openBySignal.get(norm.signalScopeKey);
      if (scopeSet) {
        for (const key of scopeSet) {
          const record = state.records.get(key);
          if (!record || record.state !== OPPORTUNITY_STATES.ENTERED) continue;
          if (record.stimulus.phaseStartedTick === norm.stimulus.phaseStartedTick) continue;
          if (!supersedeSet.has(key)) {
            supersedeSet.add(key);
            supersedeKeys.push(key);
          }
        }
      }
    }
    if (latest && tick < latest.lastSeenTick) {
      return refuseOperation('observe', OPPORTUNITY_REASONS.TICK_ORDER, {
        field: 'tick',
        tick,
        opportunityId: latest.opportunityId,
      });
    }
    for (const key of supersedeKeys) {
      const record = state.records.get(key);
      if (record && tick < record.lastSeenTick) {
        return refuseOperation('observe', OPPORTUNITY_REASONS.TICK_ORDER, {
          field: 'tick',
          tick,
          opportunityId: record.opportunityId,
        });
      }
    }
    if (!Number.isSafeInteger(state.nextOccurrence + 1)) {
      return refuseOperation('observe', OPPORTUNITY_REASONS.OPPORTUNITY_LIMIT, {
        field: 'occurrence',
        tick,
      });
    }
    if (state.records.size >= config.maxOpportunities) {
      let hasTerminal = false;
      for (const record of state.records.values()) {
        if (record.state !== OPPORTUNITY_STATES.ENTERED) {
          hasTerminal = true;
          break;
        }
      }
      if (!hasTerminal) {
        state.counters.rejectedTotal += 1;
        return refuseOperation('observe', OPPORTUNITY_REASONS.OPPORTUNITY_LIMIT, {
          field: 'capacity',
          tick,
        });
      }
    }

    const occurrence = state.nextOccurrence;
    const opportunityId = deriveOpportunityId({
      kind: norm.kind,
      sessionId: norm.sessionId,
      worldEpoch: norm.worldEpoch,
      vehicleId: norm.vehicleId,
      incarnation: norm.incarnation,
      stimulus: norm.stimulus,
    }, occurrence);

    // Commit phase: retire one terminal record if at capacity, then apply
    // supersession of open occurrences and admit the new record.
    if (state.records.size >= config.maxOpportunities) {
      const victim = retireOldestTerminal();
      if (!victim) {
        state.counters.rejectedTotal += 1;
        return refuseOperation('observe', OPPORTUNITY_REASONS.OPPORTUNITY_LIMIT, {
          field: 'capacity',
          tick,
        });
      }
    }
    const supersededIds = [];
    for (const key of supersedeKeys) {
      const record = state.records.get(key);
      if (record && record.state === OPPORTUNITY_STATES.ENTERED) {
        applyTruncationInternal(record, OPPORTUNITY_TRUNCATION_REASONS.SUPERSEDED, tick);
        supersededIds.push(record.opportunityId);
      }
    }
    state.nextOccurrence += 1;

    const key = recordKeyOf(opportunityId, occurrence);
    const record = {
      opportunityId,
      occurrence,
      kind: norm.kind,
      sessionId: norm.sessionId,
      worldEpoch: norm.worldEpoch,
      vehicleId: norm.vehicleId,
      incarnation: norm.incarnation,
      stimulus: norm.stimulus,
      segmentId: norm.segmentId,
      learningEligible: norm.learningEligible,
      segments: [{ segmentId: norm.segmentId }],
      state: OPPORTUNITY_STATES.ENTERED,
      outcome: null,
      outcomeClass: null,
      outcomeSuccess: null,
      outcomeViolation: null,
      outcomeTick: null,
      truncationReason: null,
      truncatedTick: null,
      openTick: tick,
      firstSeenTick: tick,
      lastSeenTick: tick,
      observationCount: 1,
      identityCodeUnits: norm.identityCodeUnits,
      segmentOverflowCount: 0,
      recordKey: key,
      identityKey: norm.identityKey,
      signalScopeKey: norm.signalScopeKey,
    };
    state.records.set(key, record);
    state.latestByIdentity.set(norm.identityKey, key);
    state.retainedIdentityUnits += record.identityCodeUnits;
    addOpenIndex(record);
    const counters = state.counters;
    counters.total += 1;
    counters.entered += 1;
    counters.observationTotal += 1;
    const kindEntry = counters.byKind[norm.kind];
    kindEntry.total += 1;
    kindEntry.entered += 1;
    return deepFreeze({
      ok: true,
      reason: null,
      created: true,
      repeated: false,
      supersededCount: supersededIds.length,
      supersededOpportunityIds: Object.freeze(supersededIds),
      opportunity: copyOpportunityRecord(record),
    });
  }

  function resolve(input) {
    if (state.disposed) return refuse(OPPORTUNITY_REASONS.DISPOSED);
    const inspected = inspectPlainRecord(input, OPPORTUNITY_REASONS);
    if (!inspected.ok) {
      return refuseOperation('resolve', inspected.reason, { field: inspected.field ?? null });
    }
    for (const name of inspected.names) {
      if (!RESOLVE_FIELDS.includes(name)) {
        return refuseOperation('resolve', OPPORTUNITY_REASONS.UNKNOWN_FIELD, { field: name });
      }
    }
    for (const name of RESOLVE_FIELDS) {
      if (!inspected.fields.has(name)) {
        return refuseOperation('resolve', OPPORTUNITY_REASONS.MISSING_FIELD, { field: name });
      }
    }
    const fields = inspected.fields;
    const opportunityId = fields.get('opportunityId');
    if (!isBoundedId(opportunityId, 256)) {
      return refuseOperation('resolve', OPPORTUNITY_REASONS.INVALID_IDENTITY, { field: 'opportunityId' });
    }
    const occurrence = fields.get('occurrence');
    if (!isNonNegativeSafeInteger(occurrence)) {
      return refuseOperation('resolve', OPPORTUNITY_REASONS.INVALID_FIELD, { field: 'occurrence' });
    }
    const tick = fields.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      return refuseOperation('resolve', OPPORTUNITY_REASONS.INVALID_TICK, { field: 'tick', tick: null });
    }
    const key = recordKeyOf(opportunityId, occurrence);
    const record = state.records.get(key);
    if (!record) {
      return refuseOperation('resolve', OPPORTUNITY_REASONS.OPPORTUNITY_NOT_FOUND, {
        opportunityId,
        occurrence,
        tick,
      });
    }
    const outcome = fields.get('outcome');
    const outcomeChecked = validateOutcomeForKind(record.kind, outcome);
    if (!outcomeChecked.ok) {
      return refuseOperation('resolve', outcomeChecked.reason, {
        field: 'outcome',
        outcome: typeof outcome === 'string' ? outcome : null,
        tick,
        opportunityId,
      });
    }
    if (tick < record.lastSeenTick) {
      return refuseOperation('resolve', OPPORTUNITY_REASONS.TICK_ORDER, {
        field: 'tick',
        tick,
        opportunityId,
      });
    }
    if (record.state === OPPORTUNITY_STATES.TRUNCATED) {
      return refuseOperation('resolve', OPPORTUNITY_REASONS.OPPORTUNITY_TERMINAL, {
        field: 'state',
        state: record.state,
        tick,
        opportunityId,
        contradiction: false,
        opportunity: copyOpportunityRecord(record),
      });
    }
    if (record.state === OPPORTUNITY_STATES.RESOLVED) {
      if (record.outcome === outcome) {
        state.counters.duplicateResolutionTotal += 1;
        return deepFreeze({
          ok: true,
          reason: null,
          resolved: false,
          duplicate: true,
          contradiction: false,
          opportunity: copyOpportunityRecord(record),
        });
      }
      state.counters.contradictionTotal += 1;
      setLastRefusal('resolve', OPPORTUNITY_REASONS.OUTCOME_CONTRADICTION, {
        field: 'outcome',
        tick,
      });
      return deepFreeze({
        ok: false,
        reason: OPPORTUNITY_REASONS.OUTCOME_CONTRADICTION,
        resolved: false,
        duplicate: false,
        contradiction: true,
        contradictionTotal: state.counters.contradictionTotal,
        opportunity: copyOpportunityRecord(record),
      });
    }
    applyResolutionInternal(record, outcome, tick);
    return deepFreeze({
      ok: true,
      reason: null,
      resolved: true,
      duplicate: false,
      contradiction: false,
      opportunity: copyOpportunityRecord(record),
    });
  }

  function truncate(input) {
    if (state.disposed) return refuse(OPPORTUNITY_REASONS.DISPOSED);
    const inspected = inspectPlainRecord(input, OPPORTUNITY_REASONS);
    if (!inspected.ok) {
      return refuseOperation('truncate', inspected.reason, { field: inspected.field ?? null });
    }
    for (const name of inspected.names) {
      if (!TRUNCATE_FIELDS.includes(name)) {
        return refuseOperation('truncate', OPPORTUNITY_REASONS.UNKNOWN_FIELD, { field: name });
      }
    }
    for (const name of TRUNCATE_FIELDS) {
      if (!inspected.fields.has(name)) {
        return refuseOperation('truncate', OPPORTUNITY_REASONS.MISSING_FIELD, { field: name });
      }
    }
    const fields = inspected.fields;
    const opportunityId = fields.get('opportunityId');
    if (!isBoundedId(opportunityId, 256)) {
      return refuseOperation('truncate', OPPORTUNITY_REASONS.INVALID_IDENTITY, { field: 'opportunityId' });
    }
    const occurrence = fields.get('occurrence');
    if (!isNonNegativeSafeInteger(occurrence)) {
      return refuseOperation('truncate', OPPORTUNITY_REASONS.INVALID_FIELD, { field: 'occurrence' });
    }
    const reason = fields.get('reason');
    if (typeof reason !== 'string' || !CALLER_TRUNCATION_REASONS.includes(reason)) {
      return refuseOperation('truncate', OPPORTUNITY_REASONS.INVALID_TRUNCATION_REASON, {
        field: 'reason',
        providedReason: typeof reason === 'string' ? reason : null,
      });
    }
    const tick = fields.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      return refuseOperation('truncate', OPPORTUNITY_REASONS.INVALID_TICK, { field: 'tick', tick: null });
    }
    const key = recordKeyOf(opportunityId, occurrence);
    const record = state.records.get(key);
    if (!record) {
      return refuseOperation('truncate', OPPORTUNITY_REASONS.OPPORTUNITY_NOT_FOUND, {
        opportunityId,
        occurrence,
        tick,
      });
    }
    if (tick < record.lastSeenTick) {
      return refuseOperation('truncate', OPPORTUNITY_REASONS.TICK_ORDER, {
        field: 'tick',
        tick,
        opportunityId,
      });
    }
    if (record.state === OPPORTUNITY_STATES.RESOLVED) {
      return refuseOperation('truncate', OPPORTUNITY_REASONS.OPPORTUNITY_TERMINAL, {
        field: 'state',
        state: record.state,
        tick,
        opportunityId,
      });
    }
    if (record.state === OPPORTUNITY_STATES.TRUNCATED) {
      if (record.truncationReason === reason) {
        return deepFreeze({
          ok: true,
          reason: null,
          truncated: false,
          duplicate: true,
          opportunity: copyOpportunityRecord(record),
        });
      }
      return refuseOperation('truncate', OPPORTUNITY_REASONS.OPPORTUNITY_TERMINAL, {
        field: 'state',
        state: record.state,
        tick,
        opportunityId,
      });
    }
    applyTruncationInternal(record, reason, tick);
    return deepFreeze({
      ok: true,
      reason: null,
      truncated: true,
      duplicate: false,
      opportunity: copyOpportunityRecord(record),
    });
  }

  function bulkTruncate(operation, reason, tick, segmentId) {
    const targets = [];
    for (const key of state.openKeys) {
      const record = state.records.get(key);
      if (!record || record.state !== OPPORTUNITY_STATES.ENTERED) continue;
      if (segmentId !== null) {
        const matchesOwning = record.segmentId === segmentId;
        const matchesRollover = record.segments.some((entry) => entry.segmentId === segmentId);
        if (!matchesOwning && !matchesRollover) continue;
      }
      targets.push(record);
    }
    for (const record of targets) {
      if (tick < record.lastSeenTick) {
        return refuseOperation(operation, OPPORTUNITY_REASONS.TICK_ORDER, {
          field: 'tick',
          tick,
          opportunityId: record.opportunityId,
        });
      }
    }
    const truncatedIds = [];
    for (const record of targets) {
      applyTruncationInternal(record, reason, tick);
      truncatedIds.push(record.opportunityId);
    }
    return deepFreeze({
      ok: true,
      reason: null,
      truncatedCount: truncatedIds.length,
      opportunityIds: Object.freeze(truncatedIds),
    });
  }

  function truncateOpen(input) {
    if (state.disposed) return refuse(OPPORTUNITY_REASONS.DISPOSED);
    const inspected = inspectPlainRecord(input, OPPORTUNITY_REASONS);
    if (!inspected.ok) {
      return refuseOperation('truncateOpen', inspected.reason, { field: inspected.field ?? null });
    }
    for (const name of inspected.names) {
      if (!TRUNCATE_OPEN_FIELDS.includes(name)) {
        return refuseOperation('truncateOpen', OPPORTUNITY_REASONS.UNKNOWN_FIELD, { field: name });
      }
    }
    if (!inspected.fields.has('reason')) {
      return refuseOperation('truncateOpen', OPPORTUNITY_REASONS.MISSING_FIELD, { field: 'reason' });
    }
    if (!inspected.fields.has('tick')) {
      return refuseOperation('truncateOpen', OPPORTUNITY_REASONS.MISSING_FIELD, { field: 'tick' });
    }
    const reason = inspected.fields.get('reason');
    if (typeof reason !== 'string' || !CALLER_TRUNCATION_REASONS.includes(reason)) {
      return refuseOperation('truncateOpen', OPPORTUNITY_REASONS.INVALID_TRUNCATION_REASON, {
        field: 'reason',
        providedReason: typeof reason === 'string' ? reason : null,
      });
    }
    const tick = inspected.fields.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      return refuseOperation('truncateOpen', OPPORTUNITY_REASONS.INVALID_TICK, { field: 'tick', tick: null });
    }
    let segmentId = null;
    if (inspected.fields.has('segmentId') && inspected.fields.get('segmentId') !== null) {
      segmentId = inspected.fields.get('segmentId');
      if (!isBoundedId(segmentId, OPPORTUNITY_LIMITS.identityCodeUnits)) {
        return refuseOperation('truncateOpen', OPPORTUNITY_REASONS.INVALID_SEGMENT, { field: 'segmentId' });
      }
    }
    return bulkTruncate('truncateOpen', reason, tick, segmentId);
  }

  function truncateSegment(input) {
    if (state.disposed) return refuse(OPPORTUNITY_REASONS.DISPOSED);
    const inspected = inspectPlainRecord(input, OPPORTUNITY_REASONS);
    if (!inspected.ok) {
      return refuseOperation('truncateSegment', inspected.reason, { field: inspected.field ?? null });
    }
    for (const name of inspected.names) {
      if (!TRUNCATE_SEGMENT_FIELDS.includes(name)) {
        return refuseOperation('truncateSegment', OPPORTUNITY_REASONS.UNKNOWN_FIELD, { field: name });
      }
    }
    for (const name of TRUNCATE_SEGMENT_FIELDS) {
      if (!inspected.fields.has(name)) {
        return refuseOperation('truncateSegment', OPPORTUNITY_REASONS.MISSING_FIELD, { field: name });
      }
    }
    const segmentId = inspected.fields.get('segmentId');
    if (!isBoundedId(segmentId, OPPORTUNITY_LIMITS.identityCodeUnits)) {
      return refuseOperation('truncateSegment', OPPORTUNITY_REASONS.INVALID_SEGMENT, { field: 'segmentId' });
    }
    const tick = inspected.fields.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      return refuseOperation('truncateSegment', OPPORTUNITY_REASONS.INVALID_TICK, { field: 'tick', tick: null });
    }
    return bulkTruncate(
      'truncateSegment',
      OPPORTUNITY_TRUNCATION_REASONS.SEGMENT_CLOSED,
      tick,
      segmentId,
    );
  }

  function supersedeSignal(input) {
    if (state.disposed) return refuse(OPPORTUNITY_REASONS.DISPOSED);
    const inspected = inspectPlainRecord(input, OPPORTUNITY_REASONS);
    if (!inspected.ok) {
      return refuseOperation('supersedeSignal', inspected.reason, { field: inspected.field ?? null });
    }
    for (const name of inspected.names) {
      if (!SIGNAL_SUPERSEDE_FIELDS.includes(name)) {
        return refuseOperation('supersedeSignal', OPPORTUNITY_REASONS.UNKNOWN_FIELD, { field: name });
      }
    }
    for (const name of SIGNAL_SUPERSEDE_FIELDS) {
      if (!inspected.fields.has(name)) {
        return refuseOperation('supersedeSignal', OPPORTUNITY_REASONS.MISSING_FIELD, { field: name });
      }
    }
    const fields = inspected.fields;
    const tick = fields.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      return refuseOperation('supersedeSignal', OPPORTUNITY_REASONS.INVALID_TICK, { field: 'tick', tick: null });
    }
    const worldEpoch = fields.get('worldEpoch');
    if (!isNonNegativeSafeInteger(worldEpoch)) {
      return refuseOperation('supersedeSignal', OPPORTUNITY_REASONS.INVALID_WORLD_EPOCH, { field: 'worldEpoch' });
    }
    const incarnation = fields.get('incarnation');
    if (!isNonNegativeSafeInteger(incarnation)) {
      return refuseOperation('supersedeSignal', OPPORTUNITY_REASONS.INVALID_INCARNATION, { field: 'incarnation' });
    }
    const ids = {};
    for (const name of ['sessionId', 'vehicleId', 'signalId', 'intersectionId', 'movementId']) {
      const value = fields.get(name);
      if (!isBoundedId(value, OPPORTUNITY_LIMITS.identityCodeUnits)) {
        return refuseOperation('supersedeSignal', OPPORTUNITY_REASONS.INVALID_IDENTITY, { field: name });
      }
      ids[name] = value;
    }
    const scopeKey = [
      ids.sessionId,
      String(worldEpoch),
      ids.vehicleId,
      String(incarnation),
      ids.signalId,
      ids.intersectionId,
      ids.movementId,
    ].join('\u0000');
    const keys = [];
    const scopeSet = state.openBySignal.get(scopeKey);
    if (scopeSet) {
      for (const key of scopeSet) keys.push(key);
    }
    for (const key of keys) {
      const record = state.records.get(key);
      if (record && tick < record.lastSeenTick) {
        return refuseOperation('supersedeSignal', OPPORTUNITY_REASONS.TICK_ORDER, {
          field: 'tick',
          tick,
          opportunityId: record.opportunityId,
        });
      }
    }
    const truncatedIds = [];
    for (const key of keys) {
      const record = state.records.get(key);
      if (record && record.state === OPPORTUNITY_STATES.ENTERED) {
        applyTruncationInternal(record, OPPORTUNITY_TRUNCATION_REASONS.SUPERSEDED, tick);
        truncatedIds.push(record.opportunityId);
      }
    }
    return deepFreeze({
      ok: true,
      reason: null,
      truncatedCount: truncatedIds.length,
      opportunityIds: Object.freeze(truncatedIds),
    });
  }

  function rollSegment(input) {
    if (state.disposed) return refuse(OPPORTUNITY_REASONS.DISPOSED);
    const inspected = inspectPlainRecord(input, OPPORTUNITY_REASONS);
    if (!inspected.ok) {
      return refuseOperation('rollSegment', inspected.reason, { field: inspected.field ?? null });
    }
    for (const name of inspected.names) {
      if (!ROLL_SEGMENT_FIELDS.includes(name)) {
        return refuseOperation('rollSegment', OPPORTUNITY_REASONS.UNKNOWN_FIELD, { field: name });
      }
    }
    for (const name of ROLL_SEGMENT_FIELDS) {
      if (!inspected.fields.has(name)) {
        return refuseOperation('rollSegment', OPPORTUNITY_REASONS.MISSING_FIELD, { field: name });
      }
    }
    const opportunityId = inspected.fields.get('opportunityId');
    if (!isBoundedId(opportunityId, 256)) {
      return refuseOperation('rollSegment', OPPORTUNITY_REASONS.INVALID_IDENTITY, { field: 'opportunityId' });
    }
    const occurrence = inspected.fields.get('occurrence');
    if (!isNonNegativeSafeInteger(occurrence)) {
      return refuseOperation('rollSegment', OPPORTUNITY_REASONS.INVALID_FIELD, { field: 'occurrence' });
    }
    const segmentId = inspected.fields.get('segmentId');
    if (!isBoundedId(segmentId, OPPORTUNITY_LIMITS.identityCodeUnits)) {
      return refuseOperation('rollSegment', OPPORTUNITY_REASONS.INVALID_SEGMENT, { field: 'segmentId' });
    }
    const record = state.records.get(recordKeyOf(opportunityId, occurrence));
    if (!record) {
      return refuseOperation('rollSegment', OPPORTUNITY_REASONS.OPPORTUNITY_NOT_FOUND, {
        opportunityId,
        occurrence,
      });
    }
    if (record.state !== OPPORTUNITY_STATES.ENTERED) {
      return refuseOperation('rollSegment', OPPORTUNITY_REASONS.OPPORTUNITY_TERMINAL, {
        field: 'state',
        state: record.state,
        opportunityId,
      });
    }
    if (record.segments.some((entry) => entry.segmentId === segmentId)) {
      return deepFreeze({
        ok: true,
        reason: null,
        recorded: false,
        duplicate: true,
        overflow: false,
        segmentCount: record.segments.length,
        overflowCount: record.segmentOverflowCount,
        opportunity: copyOpportunityRecord(record),
      });
    }
    if (record.segments.length >= OPPORTUNITY_LIMITS.segmentsPerOpportunity) {
      record.segmentOverflowCount += 1;
      state.counters.segmentOverflowTotal += 1;
      return deepFreeze({
        ok: true,
        reason: null,
        recorded: false,
        duplicate: false,
        overflow: true,
        segmentCount: record.segments.length,
        overflowCount: record.segmentOverflowCount,
        opportunity: copyOpportunityRecord(record),
      });
    }
    record.segments.push({ segmentId });
    return deepFreeze({
      ok: true,
      reason: null,
      recorded: true,
      duplicate: false,
      overflow: false,
      segmentCount: record.segments.length,
      overflowCount: record.segmentOverflowCount,
      opportunity: copyOpportunityRecord(record),
    });
  }

  function getOpportunity(opportunityId, occurrence) {
    if (state.disposed) return null;
    if (!isBoundedId(opportunityId, 256) || !isNonNegativeSafeInteger(occurrence)) return null;
    const record = state.records.get(recordKeyOf(opportunityId, occurrence));
    return record ? copyOpportunityRecord(record) : null;
  }

  function listRetained() {
    if (state.disposed) return Object.freeze([]);
    const out = [];
    for (const record of state.records.values()) out.push(copyOpportunityRecord(record));
    return Object.freeze(out);
  }

  function listOpen() {
    if (state.disposed) return Object.freeze([]);
    const out = [];
    for (const key of state.openKeys) {
      const record = state.records.get(key);
      if (record && record.state === OPPORTUNITY_STATES.ENTERED) {
        out.push(copyOpportunityRecord(record));
      }
    }
    return Object.freeze(out);
  }

  function getDenominators() {
    const counters = state.counters;
    return deepFreeze({
      total: counters.total,
      entered: counters.entered,
      open: counters.entered,
      certain: counters.certain,
      success: counters.success,
      failure: counters.failure,
      incomplete: counters.incomplete,
      learningEligibleCertain: counters.learningEligibleCertain,
      byKind: copyKindCounters(counters.byKind),
      byOutcome: copyCountMap(counters.outcomes, OUTCOME_VALUES),
      byTruncationReason: copyCountMap(counters.byTruncationReason, TRUNCATION_REASON_VALUES),
    });
  }

  function memorySnapshot() {
    const live = !state.disposed;
    const retained = live ? state.records.size : 0;
    const identityUnits = live ? state.retainedIdentityUnits : 0;
    const identityBytes = identityUnits * 2;
    const retainedDenseBytes = retained * OPPORTUNITY_LIMITS.denseRecordBytes;
    const estimatedBytes = retainedDenseBytes + identityBytes;
    return deepFreeze({
      denseRecordBytes: OPPORTUNITY_LIMITS.denseRecordBytes,
      identityCodeUnits: identityUnits,
      identityBytes,
      retainedDenseBytes,
      estimatedBytes,
      ceilingBytes,
      budgetBytes: OPPORTUNITY_LIMITS.budgetBytes,
      withinBudget: ceilingBytes <= OPPORTUNITY_LIMITS.budgetBytes,
    });
  }

  function stats() {
    const live = !state.disposed;
    const retained = live ? state.records.size : 0;
    const identityUnits = live ? state.retainedIdentityUnits : 0;
    const estimatedBytes = retained * OPPORTUNITY_LIMITS.denseRecordBytes + identityUnits * 2;
    const counters = state.counters;
    return deepFreeze({
      version: OPPORTUNITIES_VERSION,
      schemaVersion: OPPORTUNITIES_SCHEMA_VERSION,
      units: OPPORTUNITIES_UNITS,
      tickHz: OPPORTUNITIES_TICK_HZ,
      fixedDt: OPPORTUNITIES_FIXED_DT,
      maxOpportunities: config.maxOpportunities,
      retained,
      open: live ? counters.entered : 0,
      resolved: live ? state.retainedResolved : 0,
      truncated: live ? state.retainedTruncated : 0,
      identityUnits,
      estimatedBytes,
      ceilingBytes,
      budgetBytes: OPPORTUNITY_LIMITS.budgetBytes,
      withinBudget: ceilingBytes <= OPPORTUNITY_LIMITS.budgetBytes,
      nextOccurrence: state.nextOccurrence,
      disposed: state.disposed,
      counters: deepFreeze({
        total: counters.total,
        entered: counters.entered,
        certain: counters.certain,
        success: counters.success,
        failure: counters.failure,
        incomplete: counters.incomplete,
        learningEligibleCertain: counters.learningEligibleCertain,
        outcomes: copyCountMap(counters.outcomes, OUTCOME_VALUES),
        byKind: copyKindCounters(counters.byKind),
        byTruncationReason: copyCountMap(counters.byTruncationReason, TRUNCATION_REASON_VALUES),
        rejectedTotal: counters.rejectedTotal,
        refusedTotal: counters.refusedTotal,
        retiredTotal: counters.retiredTotal,
        duplicateResolutionTotal: counters.duplicateResolutionTotal,
        contradictionTotal: counters.contradictionTotal,
        segmentOverflowTotal: counters.segmentOverflowTotal,
        observationTotal: counters.observationTotal,
        repeatedObservationTotal: counters.repeatedObservationTotal,
      }),
      denominators: getDenominators(),
      lastRefusal: state.lastRefusal,
      memory: memorySnapshot(),
    });
  }

  function readModel(options) {
    let includeRecords = true;
    if (options !== undefined) {
      const inspected = inspectPlainRecord(options, OPPORTUNITY_REASONS);
      if (!inspected.ok) {
        throw makeConfigError('readModel options must be a plain object', OPPORTUNITY_REASONS.INVALID_OPTIONS, TypeError);
      }
      for (const name of inspected.names) {
        if (name !== 'includeRecords') {
          throw makeConfigError(`unknown readModel option "${name}"`, OPPORTUNITY_REASONS.UNKNOWN_FIELD, TypeError);
        }
      }
      if (inspected.fields.has('includeRecords')) {
        includeRecords = inspected.fields.get('includeRecords');
        if (typeof includeRecords !== 'boolean') {
          throw makeConfigError('includeRecords must be boolean', OPPORTUNITY_REASONS.INVALID_OPTIONS, TypeError);
        }
      }
    }
    const denominators = getDenominators();
    const live = !state.disposed;
    const retained = live ? state.records.size : 0;
    const records = includeRecords ? listRetained() : Object.freeze([]);
    const identityUnits = live ? state.retainedIdentityUnits : 0;
    const estimatedBytes = retained * OPPORTUNITY_LIMITS.denseRecordBytes + identityUnits * 2;
    return deepFreeze({
      version: OPPORTUNITIES_VERSION,
      schemaVersion: OPPORTUNITIES_SCHEMA_VERSION,
      units: OPPORTUNITIES_UNITS,
      tickHz: OPPORTUNITIES_TICK_HZ,
      fixedDt: OPPORTUNITIES_FIXED_DT,
      kind: 'opportunity-registry',
      limits: {
        maxOpportunities: config.maxOpportunities,
        denseRecordBytes: OPPORTUNITY_LIMITS.denseRecordBytes,
        identityCodeUnits: OPPORTUNITY_LIMITS.identityCodeUnits,
        derivedRecordCeilingBytes: OPPORTUNITY_LIMITS.derivedRecordCeilingBytes,
        defaultCeilingBytes: OPPORTUNITY_LIMITS.defaultCeilingBytes,
        maxCeilingBytes: OPPORTUNITY_LIMITS.maxCeilingBytes,
        ceilingBytes,
        budgetBytes: OPPORTUNITY_LIMITS.budgetBytes,
        segmentsPerOpportunity: OPPORTUNITY_LIMITS.segmentsPerOpportunity,
        maxRelatedIds: OPPORTUNITY_LIMITS.maxRelatedIds,
        maxConfiguredCeilingWithinBudget: ceilingBytes <= OPPORTUNITY_LIMITS.budgetBytes,
      },
      denominators,
      availability: buildOpportunityAvailability(denominators),
      recordCount: retained,
      records,
      identityUnits,
      estimatedBytes,
      memory: memorySnapshot(),
      disposed: state.disposed,
    });
  }

  function dispose() {
    if (state.disposed) {
      return deepFreeze({ ok: true, disposed: true, alreadyDisposed: true, truncatedOpen: 0 });
    }
    const openKeys = [...state.openKeys];
    for (const key of openKeys) {
      const record = state.records.get(key);
      if (record && record.state === OPPORTUNITY_STATES.ENTERED) {
        applyTruncationInternal(record, OPPORTUNITY_TRUNCATION_REASONS.DISPOSED, record.lastSeenTick);
      }
    }
    state.records.clear();
    state.latestByIdentity.clear();
    state.openKeys.clear();
    state.openBySignal.clear();
    state.retainedResolved = 0;
    state.retainedTruncated = 0;
    state.retainedIdentityUnits = 0;
    state.disposed = true;
    return deepFreeze({
      ok: true,
      disposed: true,
      alreadyDisposed: false,
      truncatedOpen: openKeys.length,
    });
  }

  return Object.freeze({
    get config() { return config; },
    get maxOpportunities() { return config.maxOpportunities; },
    get disposed() { return state.disposed; },
    observe,
    resolve,
    truncate,
    truncateOpen,
    truncateSegment,
    supersedeSignal,
    rollSegment,
    getOpportunity,
    listRetained,
    listOpen,
    getDenominators,
    stats,
    getStats: stats,
    readModel,
    dispose,
  });
}

/* -------------------------------------------------------------------------- */
/* Eligibility windows and reaction-time observability                        */
/* -------------------------------------------------------------------------- */

const WINDOW_OBSERVE_FIELDS = Object.freeze([
  'opportunityId', 'occurrence', 'kind', 'sessionId', 'worldEpoch', 'vehicleId',
  'incarnation', 'segmentId', 'segmentMode', 'learningEligible', 'tick',
  'controlledFixture', 'occluded', 'cameraVerticalFovRad', 'stimulusAngleRad',
  'causes',
]);
const WINDOW_REQUIRED_FIELDS = Object.freeze([
  'opportunityId', 'occurrence', 'kind', 'sessionId', 'worldEpoch', 'vehicleId',
  'incarnation', 'segmentId', 'segmentMode', 'learningEligible', 'tick',
]);
const RESPOND_FIELDS = Object.freeze(['opportunityId', 'occurrence', 'tick']);
const WINDOW_IDENTITY_FIELDS = Object.freeze([
  'opportunityId', 'occurrence', 'kind', 'sessionId', 'worldEpoch', 'vehicleId',
  'incarnation', 'segmentId', 'segmentMode', 'learningEligible',
]);

function normalizeWindowOptions(options) {
  let maxWindows = WINDOW_LIMITS.defaultMaxWindows;
  if (options !== undefined) {
    const inspected = inspectPlainRecord(options, ELIGIBILITY_REASONS);
    if (!inspected.ok) {
      throw makeConfigError('eligibility window options must be a plain object', inspected.reason, TypeError);
    }
    for (const name of inspected.names) {
      if (name !== 'maxWindows') {
        throw makeConfigError(`unknown eligibility window option "${name}"`, ELIGIBILITY_REASONS.UNKNOWN_FIELD, TypeError);
      }
    }
    if (inspected.fields.has('maxWindows')) {
      maxWindows = inspected.fields.get('maxWindows');
      if (!Number.isSafeInteger(maxWindows)
        || maxWindows < WINDOW_LIMITS.minMaxWindows
        || maxWindows > WINDOW_LIMITS.maxMaxWindows) {
        throw makeConfigError(
          `maxWindows must be an integer in ${WINDOW_LIMITS.minMaxWindows}..${WINDOW_LIMITS.maxMaxWindows}`,
          ELIGIBILITY_REASONS.INVALID_OPTIONS,
          RangeError,
        );
      }
    }
  }
  return Object.freeze({ maxWindows });
}

function segmentExclusionCause(segmentMode, learningEligible) {
  if (segmentMode === 'LEARNING' && learningEligible === true) return null;
  if (segmentMode === 'AUTO') return 'AUTO_SEGMENT';
  return 'MANUAL_SEGMENT';
}

function validateWindowObserveInput(input) {
  const inspected = inspectPlainRecord(input, ELIGIBILITY_REASONS);
  if (!inspected.ok) return inspected;
  for (const name of inspected.names) {
    if (!WINDOW_OBSERVE_FIELDS.includes(name)) {
      return { ok: false, reason: ELIGIBILITY_REASONS.UNKNOWN_FIELD, field: name };
    }
  }
  const fields = inspected.fields;
  for (const name of WINDOW_REQUIRED_FIELDS) {
    if (!fields.has(name)) {
      return { ok: false, reason: ELIGIBILITY_REASONS.MISSING_FIELD, field: name };
    }
  }
  const opportunityId = fields.get('opportunityId');
  if (!isBoundedId(opportunityId, WINDOW_LIMITS.identityCodeUnits)) {
    return { ok: false, reason: ELIGIBILITY_REASONS.INVALID_IDENTITY, field: 'opportunityId' };
  }
  const occurrence = fields.get('occurrence');
  if (!isNonNegativeSafeInteger(occurrence)) {
    return { ok: false, reason: ELIGIBILITY_REASONS.INVALID_FIELD, field: 'occurrence' };
  }
  const kind = fields.get('kind');
  if (typeof kind !== 'string' || !KIND_SET.has(kind)) {
    return { ok: false, reason: ELIGIBILITY_REASONS.INVALID_KIND, field: 'kind' };
  }
  const sessionId = fields.get('sessionId');
  if (!isBoundedId(sessionId, WINDOW_LIMITS.identityCodeUnits)) {
    return { ok: false, reason: ELIGIBILITY_REASONS.INVALID_IDENTITY, field: 'sessionId' };
  }
  const worldEpoch = fields.get('worldEpoch');
  if (!isNonNegativeSafeInteger(worldEpoch)) {
    return { ok: false, reason: ELIGIBILITY_REASONS.INVALID_WORLD_EPOCH, field: 'worldEpoch' };
  }
  const vehicleId = fields.get('vehicleId');
  if (!isBoundedId(vehicleId, WINDOW_LIMITS.identityCodeUnits)) {
    return { ok: false, reason: ELIGIBILITY_REASONS.INVALID_IDENTITY, field: 'vehicleId' };
  }
  const incarnation = fields.get('incarnation');
  if (!isNonNegativeSafeInteger(incarnation)) {
    return { ok: false, reason: ELIGIBILITY_REASONS.INVALID_INCARNATION, field: 'incarnation' };
  }
  const segmentId = fields.get('segmentId');
  if (!isBoundedId(segmentId, WINDOW_LIMITS.identityCodeUnits)) {
    return { ok: false, reason: ELIGIBILITY_REASONS.INVALID_IDENTITY, field: 'segmentId' };
  }
  const segmentMode = fields.get('segmentMode');
  if (typeof segmentMode !== 'string' || !SEGMENT_MODE_SET.has(segmentMode)) {
    return { ok: false, reason: ELIGIBILITY_REASONS.INVALID_SEGMENT_MODE, field: 'segmentMode' };
  }
  const learningEligible = fields.get('learningEligible');
  if (typeof learningEligible !== 'boolean') {
    return { ok: false, reason: ELIGIBILITY_REASONS.INVALID_LEARNING_ELIGIBILITY, field: 'learningEligible' };
  }
  if (segmentMode !== 'LEARNING' && learningEligible === true) {
    return { ok: false, reason: ELIGIBILITY_REASONS.INVALID_SEGMENT_ELIGIBILITY, field: 'learningEligible' };
  }
  const tick = fields.get('tick');
  if (!isNonNegativeSafeInteger(tick)) {
    return { ok: false, reason: ELIGIBILITY_REASONS.INVALID_TICK, field: 'tick' };
  }
  const identityCodeUnits = opportunityId.length
    + kind.length
    + sessionId.length
    + vehicleId.length
    + segmentId.length
    + segmentMode.length
    + String(occurrence).length
    + String(worldEpoch).length
    + String(incarnation).length;
  if (identityCodeUnits > WINDOW_LIMITS.identityCodeUnits) {
    return { ok: false, reason: ELIGIBILITY_REASONS.IDENTITY_LIMIT, field: 'identity' };
  }

  const observabilityInput = {};
  for (const name of ['controlledFixture', 'occluded', 'cameraVerticalFovRad', 'stimulusAngleRad']) {
    if (fields.has(name)) observabilityInput[name] = fields.get(name);
  }
  const observability = classifyObservability(observabilityInput);
  if (!observability.ok) {
    return {
      ok: false,
      reason: observability.reason === ELIGIBILITY_REASONS.UNKNOWN_FIELD
        ? ELIGIBILITY_REASONS.UNKNOWN_FIELD
        : ELIGIBILITY_REASONS.INVALID_OBSERVABILITY,
      field: observability.field ?? null,
    };
  }

  const combinedCauses = [];
  const seenCauses = new Set();
  if (fields.has('causes')) {
    const rawCauses = fields.get('causes');
    if (!Array.isArray(rawCauses)) {
      return { ok: false, reason: ELIGIBILITY_REASONS.INVALID_CAUSE, field: 'causes' };
    }
    if (rawCauses.length > WINDOW_LIMITS.maxCauses) {
      return { ok: false, reason: ELIGIBILITY_REASONS.CAUSE_LIMIT, field: 'causes' };
    }
    for (let index = 0; index < rawCauses.length; index += 1) {
      if (!(index in rawCauses)) {
        return { ok: false, reason: ELIGIBILITY_REASONS.INVALID_CAUSE, field: 'causes' };
      }
      const cause = rawCauses[index];
      if (typeof cause !== 'string' || !Object.prototype.hasOwnProperty.call(ELIGIBILITY_CAUSE_LABELS, cause)) {
        return { ok: false, reason: ELIGIBILITY_REASONS.INVALID_CAUSE, field: 'causes' };
      }
      if (seenCauses.has(cause)) {
        return { ok: false, reason: ELIGIBILITY_REASONS.DUPLICATE_CAUSE, field: 'causes' };
      }
      seenCauses.add(cause);
      combinedCauses.push(cause);
    }
  }
  const addAutomaticCause = (cause) => {
    if (cause === null) return;
    if (seenCauses.has(cause)) return;
    seenCauses.add(cause);
    combinedCauses.push(cause);
  };
  addAutomaticCause(segmentExclusionCause(segmentMode, learningEligible));
  if (observability.observable !== true) addAutomaticCause(observability.cause);
  const resolved = resolveEligibilityCauses(combinedCauses);
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason, field: resolved.field ?? 'causes' };
  }
  return {
    ok: true,
    normalized: {
      opportunityId,
      occurrence,
      kind,
      sessionId,
      worldEpoch,
      vehicleId,
      incarnation,
      segmentId,
      segmentMode,
      learningEligible,
      tick,
      identityCodeUnits,
      windowKey: windowKeyOf(opportunityId, occurrence),
      observability,
      candidate: {
        label: resolved.label,
        class: resolved.class,
        cause: resolved.cause,
        precedence: resolved.precedence,
      },
    },
  };
}

const LABEL_KEYS = Object.freeze(Object.keys(ELIGIBILITY_LABELS));
const REACTION_REASON_VALUES = Object.freeze(Object.values(REACTION_REFUSAL_REASONS));

function windowKeyOf(opportunityId, occurrence) {
  return `${opportunityId}\u0000${occurrence}`;
}

function emptyWindowCounters() {
  return {
    admittedTotal: 0,
    retiredTotal: 0,
    refusedTotal: 0,
    reclassifiedTotal: 0,
    reactionWindowsOpened: 0,
    reactionSamples: 0,
    refusedResponses: 0,
    preferenceReactionSamples: 0,
    nonPreferenceReactionSamples: 0,
    reactionTicksTotal: 0,
    preferenceReactionTicksTotal: 0,
    nonPreferenceReactionTicksTotal: 0,
    refusalReasons: zeroMap(REACTION_REASON_VALUES),
    byLabel: zeroMap(LABEL_KEYS),
  };
}

function copyWindowRecord(record) {
  return deepFreeze({
    version: OPPORTUNITIES_SCHEMA_VERSION,
    opportunityId: record.opportunityId,
    occurrence: record.occurrence,
    kind: record.kind,
    sessionId: record.sessionId,
    worldEpoch: record.worldEpoch,
    vehicleId: record.vehicleId,
    incarnation: record.incarnation,
    segmentId: record.segmentId,
    segmentMode: record.segmentMode,
    learningEligible: record.learningEligible,
    label: record.label,
    class: record.class,
    cause: record.cause,
    precedence: record.precedence,
    observability: { ...record.observability },
    firstSeenTick: record.firstSeenTick,
    lastSeenTick: record.lastSeenTick,
    observationCount: record.observationCount,
    reactionWindowOpened: record.reactionWindowOpened,
    reactionOpenedTick: record.reactionOpenedTick,
    reactionSample: record.reactionSample ? { ...record.reactionSample } : null,
    preferenceUsable: !!(record.reactionSample && record.reactionSample.preferenceUsable === true),
    reclassifications: record.reclassifications,
    reactionRefusalCount: record.reactionRefusalCount,
    lastReactionRefusal: record.lastReactionRefusal ? { ...record.lastReactionRefusal } : null,
    identityCodeUnits: record.identityCodeUnits,
  });
}

function buildEligibilityAvailability(denominators) {
  return deepFreeze({
    states: AVAILABILITY_STATES,
    eligibleFraction: ratioMetric(
      'eligibleFraction',
      'ratio',
      denominators.eligible,
      denominators.total,
      READ_MODEL_UNAVAILABLE_REASONS.NO_ELIGIBILITY_WINDOWS,
    ),
    externalConstraintFraction: ratioMetric(
      'externalConstraintFraction',
      'ratio',
      denominators.externalConstraint,
      denominators.total,
      READ_MODEL_UNAVAILABLE_REASONS.NO_ELIGIBILITY_WINDOWS,
    ),
    excludedFraction: ratioMetric(
      'excludedFraction',
      'ratio',
      denominators.excluded,
      denominators.total,
      READ_MODEL_UNAVAILABLE_REASONS.NO_ELIGIBILITY_WINDOWS,
    ),
    reactionMeanSeconds: meanMetric(
      'reactionMeanSeconds',
      'seconds',
      denominators.preferenceReactionTicksTotal / OPPORTUNITIES_TICK_HZ,
      denominators.preferenceReactionSamples,
      READ_MODEL_UNAVAILABLE_REASONS.NO_REACTION_SAMPLES,
    ),
  });
}

/**
 * Create the bounded eligibility-window registry with closed monotone labels,
 * observability classification and reaction-time windows. Options accept only
 * `maxWindows` (default 4096, integer 32..7168); malformed configuration throws
 * TypeError/RangeError. Runtime operations return frozen outcomes with closed
 * codes and never throw on malformed input.
 */
export function createEligibilityWindows(options) {
  const config = normalizeWindowOptions(options);
  const ceilingBytes = config.maxWindows * WINDOW_LIMITS.derivedRecordCeilingBytes;

  function freshState() {
    return {
      windows: new Map(),
      retainedIdentityUnits: 0,
      counters: emptyWindowCounters(),
      lastRefusal: null,
      lastReactionRefusal: null,
      disposed: false,
    };
  }

  let state = freshState();

  function setLastRefusal(operation, reason, extras) {
    state.lastRefusal = deepFreeze({
      operation,
      reason,
      field: extras && extras.field !== undefined ? extras.field : null,
      tick: extras && extras.tick !== undefined ? extras.tick : null,
    });
  }

  function refuseOperation(operation, reason, extras) {
    state.counters.refusedTotal += 1;
    setLastRefusal(operation, reason, extras);
    return refuse(reason, extras);
  }

  function countReactionRefusal(reason, details, record, tick) {
    const counters = state.counters;
    counters.refusedResponses += 1;
    if (Object.prototype.hasOwnProperty.call(counters.refusalReasons, reason)) {
      counters.refusalReasons[reason] += 1;
    }
    const normalizedTick = isNonNegativeSafeInteger(tick) ? tick : null;
    state.lastReactionRefusal = deepFreeze({
      reason,
      tick: normalizedTick,
      opportunityId: details && details.opportunityId !== undefined ? details.opportunityId : null,
      occurrence: details && details.occurrence !== undefined ? details.occurrence : null,
      field: details && details.field !== undefined ? details.field : null,
    });
    if (record) {
      record.reactionRefusalCount += 1;
      record.lastReactionRefusal = deepFreeze({ reason, tick: normalizedTick });
    }
    return deepFreeze({
      ok: false,
      reason,
      accepted: false,
      duplicate: reason === REACTION_REFUSAL_REASONS.REACTION_ALREADY_RECORDED,
      durationTicks: null,
      durationSeconds: null,
      sample: null,
      preferenceUsable: false,
      window: record ? copyWindowRecord(record) : null,
    });
  }

  function observe(input) {
    if (state.disposed) return refuse(ELIGIBILITY_REASONS.DISPOSED);
    const validated = validateWindowObserveInput(input);
    if (!validated.ok) {
      return refuseOperation('observe', validated.reason, {
        field: validated.field ?? null,
        tick: null,
      });
    }
    const norm = validated.normalized;
    const tick = norm.tick;
    const key = norm.windowKey;
    const existing = state.windows.get(key);

    if (existing) {
      for (const field of WINDOW_IDENTITY_FIELDS) {
        if (existing[field] !== norm[field]) {
          return refuseOperation('observe', ELIGIBILITY_REASONS.WINDOW_IDENTITY_MISMATCH, {
            field,
            tick,
          });
        }
      }
      if (tick < existing.lastSeenTick) {
        return refuseOperation('observe', ELIGIBILITY_REASONS.TICK_ORDER, { field: 'tick', tick });
      }
      existing.observationCount += 1;
      existing.lastSeenTick = tick;
      existing.observability = freezeObservability(norm.observability);
      let reclassified = false;
      if (norm.candidate.precedence < existing.precedence) {
        const oldLabel = existing.label;
        const oldClass = existing.class;
        const counters = state.counters;
        counters.byLabel[oldLabel] -= 1;
        counters.byLabel[norm.candidate.label] += 1;
        counters.reclassifiedTotal += 1;
        existing.label = norm.candidate.label;
        existing.class = norm.candidate.class;
        existing.cause = norm.candidate.cause;
        existing.precedence = norm.candidate.precedence;
        existing.reclassifications += 1;
        reclassified = true;
        if (oldClass === ELIGIBILITY_CLASSES.ELIGIBLE
          && existing.class !== ELIGIBILITY_CLASSES.ELIGIBLE
          && existing.reactionSample
          && existing.reactionSample.preferenceUsable === true) {
          const degraded = deepFreeze({ ...existing.reactionSample, preferenceUsable: false });
          existing.reactionSample = degraded;
          counters.preferenceReactionSamples -= 1;
          counters.preferenceReactionTicksTotal -= degraded.durationTicks;
          counters.nonPreferenceReactionSamples += 1;
          counters.nonPreferenceReactionTicksTotal += degraded.durationTicks;
        }
      }
      return deepFreeze({
        ok: true,
        reason: null,
        created: false,
        updated: true,
        reclassified,
        window: copyWindowRecord(existing),
      });
    }

    if (state.windows.size >= config.maxWindows) {
      const oldestKey = state.windows.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = state.windows.get(oldestKey);
        state.windows.delete(oldestKey);
        state.retainedIdentityUnits -= oldest.identityCodeUnits;
        state.counters.retiredTotal += 1;
      }
    }

    const record = {
      windowKey: key,
      opportunityId: norm.opportunityId,
      occurrence: norm.occurrence,
      kind: norm.kind,
      sessionId: norm.sessionId,
      worldEpoch: norm.worldEpoch,
      vehicleId: norm.vehicleId,
      incarnation: norm.incarnation,
      segmentId: norm.segmentId,
      segmentMode: norm.segmentMode,
      learningEligible: norm.learningEligible,
      label: norm.candidate.label,
      class: norm.candidate.class,
      cause: norm.candidate.cause,
      precedence: norm.candidate.precedence,
      observability: freezeObservability(norm.observability),
      firstSeenTick: tick,
      lastSeenTick: tick,
      observationCount: 1,
      reactionWindowOpened: false,
      reactionOpenedTick: null,
      reactionSample: null,
      reclassifications: 0,
      reactionRefusalCount: 0,
      lastReactionRefusal: null,
      identityCodeUnits: norm.identityCodeUnits,
    };
    state.windows.set(key, record);
    state.retainedIdentityUnits += record.identityCodeUnits;
    const counters = state.counters;
    counters.admittedTotal += 1;
    counters.byLabel[record.label] += 1;
    if (record.label === 'FREE_TRAFFIC'
      && record.class === ELIGIBILITY_CLASSES.ELIGIBLE
      && record.observability.observable === true) {
      record.reactionWindowOpened = true;
      record.reactionOpenedTick = tick;
      counters.reactionWindowsOpened += 1;
    }
    return deepFreeze({
      ok: true,
      reason: null,
      created: true,
      updated: false,
      reclassified: false,
      window: copyWindowRecord(record),
    });
  }

  function respond(input) {
    if (state.disposed) {
      return refuse(REACTION_REFUSAL_REASONS.DISPOSED, {
        accepted: false,
        duplicate: false,
        durationTicks: null,
        durationSeconds: null,
        sample: null,
        preferenceUsable: false,
        window: null,
      });
    }
    const inspected = inspectPlainRecord(input, ELIGIBILITY_REASONS);
    if (!inspected.ok) {
      return countReactionRefusal(
        REACTION_REFUSAL_REASONS.INVALID_RESPONSE,
        { field: inspected.field ?? null },
        null,
        null,
      );
    }
    for (const name of inspected.names) {
      if (!RESPOND_FIELDS.includes(name)) {
        return countReactionRefusal(
          REACTION_REFUSAL_REASONS.INVALID_RESPONSE,
          { field: name },
          null,
          null,
        );
      }
    }
    for (const name of RESPOND_FIELDS) {
      if (!inspected.fields.has(name)) {
        return countReactionRefusal(
          REACTION_REFUSAL_REASONS.INVALID_RESPONSE,
          { field: name },
          null,
          null,
        );
      }
    }
    const opportunityId = inspected.fields.get('opportunityId');
    if (!isBoundedId(opportunityId, WINDOW_LIMITS.identityCodeUnits)) {
      return countReactionRefusal(
        REACTION_REFUSAL_REASONS.INVALID_RESPONSE,
        { field: 'opportunityId' },
        null,
        null,
      );
    }
    const occurrence = inspected.fields.get('occurrence');
    if (!isNonNegativeSafeInteger(occurrence)) {
      return countReactionRefusal(
        REACTION_REFUSAL_REASONS.INVALID_RESPONSE,
        { field: 'occurrence' },
        null,
        null,
      );
    }
    const tick = inspected.fields.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      return countReactionRefusal(
        REACTION_REFUSAL_REASONS.INVALID_RESPONSE,
        { field: 'tick' },
        null,
        null,
      );
    }
    const details = { opportunityId, occurrence, tick };
    const record = state.windows.get(windowKeyOf(opportunityId, occurrence));
    if (!record) {
      return countReactionRefusal(
        REACTION_REFUSAL_REASONS.WINDOW_NOT_FOUND,
        details,
        null,
        tick,
      );
    }
    if (record.label === 'NOT_OBSERVABLE') {
      return countReactionRefusal(
        REACTION_REFUSAL_REASONS.NOT_OBSERVABLE,
        details,
        record,
        tick,
      );
    }
    if (record.label === 'PAUSE'
      || record.label === 'FOCUS_LOST'
      || record.label === 'MANUAL_SEGMENT'
      || record.label === 'AUTO_SEGMENT') {
      return countReactionRefusal(
        REACTION_REFUSAL_REASONS.SEGMENT_EXCLUDED,
        details,
        record,
        tick,
      );
    }
    if (record.class !== ELIGIBILITY_CLASSES.ELIGIBLE) {
      return countReactionRefusal(
        REACTION_REFUSAL_REASONS.EXTERNAL_CONSTRAINT,
        details,
        record,
        tick,
      );
    }
    if (record.reactionWindowOpened !== true || record.reactionOpenedTick === null) {
      return countReactionRefusal(
        REACTION_REFUSAL_REASONS.NO_REACTION_WINDOW,
        details,
        record,
        tick,
      );
    }
    if (record.reactionSample !== null) {
      return countReactionRefusal(
        REACTION_REFUSAL_REASONS.REACTION_ALREADY_RECORDED,
        details,
        record,
        tick,
      );
    }
    if (tick < record.reactionOpenedTick) {
      return countReactionRefusal(
        REACTION_REFUSAL_REASONS.RESPONSE_BEFORE_OPEN,
        details,
        record,
        tick,
      );
    }
    const durationTicks = tick - record.reactionOpenedTick;
    const durationSeconds = durationTicks / OPPORTUNITIES_TICK_HZ;
    const sample = deepFreeze({
      opportunityId: record.opportunityId,
      occurrence: record.occurrence,
      kind: record.kind,
      sessionId: record.sessionId,
      worldEpoch: record.worldEpoch,
      vehicleId: record.vehicleId,
      incarnation: record.incarnation,
      segmentId: record.segmentId,
      openedTick: record.reactionOpenedTick,
      responseTick: tick,
      durationTicks,
      durationSeconds,
      reactionTicks: durationTicks,
      reactionSeconds: durationSeconds,
      preferenceUsable: true,
    });
    record.reactionSample = sample;
    const counters = state.counters;
    counters.reactionSamples += 1;
    counters.preferenceReactionSamples += 1;
    counters.reactionTicksTotal += durationTicks;
    counters.preferenceReactionTicksTotal += durationTicks;
    return deepFreeze({
      ok: true,
      reason: null,
      accepted: true,
      duplicate: false,
      durationTicks,
      durationSeconds,
      openedTick: record.reactionOpenedTick,
      responseTick: tick,
      preferenceUsable: true,
      sample: { ...sample },
      window: copyWindowRecord(record),
    });
  }

  function getWindow(opportunityId, occurrence) {
    if (state.disposed) return null;
    if (!isBoundedId(opportunityId, WINDOW_LIMITS.identityCodeUnits)
      || !isNonNegativeSafeInteger(occurrence)) {
      return null;
    }
    const record = state.windows.get(windowKeyOf(opportunityId, occurrence));
    return record ? copyWindowRecord(record) : null;
  }

  function listRetained() {
    if (state.disposed) return Object.freeze([]);
    const out = [];
    for (const record of state.windows.values()) out.push(copyWindowRecord(record));
    return Object.freeze(out);
  }

  function getDenominators() {
    const counters = state.counters;
    const byLabel = copyCountMap(counters.byLabel, LABEL_KEYS);
    const byClass = {
      ELIGIBLE: 0,
      EXTERNAL_CONSTRAINT: 0,
      EXCLUDED: 0,
    };
    let eligible = 0;
    let externalConstraint = 0;
    let excluded = 0;
    for (const label of LABEL_KEYS) {
      const count = byLabel[label];
      const labelClass = ELIGIBILITY_LABELS[label].class;
      byClass[labelClass] += count;
      if (labelClass === ELIGIBILITY_CLASSES.ELIGIBLE) eligible += count;
      else if (labelClass === ELIGIBILITY_CLASSES.EXTERNAL_CONSTRAINT) externalConstraint += count;
      else excluded += count;
    }
    return deepFreeze({
      total: counters.admittedTotal,
      eligible,
      externalConstraint,
      excluded,
      byLabel,
      byClass,
      reactionWindowsOpened: counters.reactionWindowsOpened,
      reactionSamples: counters.reactionSamples,
      refusedResponses: counters.refusedResponses,
      refusalReasons: copyCountMap(counters.refusalReasons, REACTION_REASON_VALUES),
      preferenceReactionSamples: counters.preferenceReactionSamples,
      nonPreferenceReactionSamples: counters.nonPreferenceReactionSamples,
      reactionTicksTotal: counters.reactionTicksTotal,
      preferenceReactionTicksTotal: counters.preferenceReactionTicksTotal,
      nonPreferenceReactionTicksTotal: counters.nonPreferenceReactionTicksTotal,
      preferenceEvidence: {
        usableSamples: counters.preferenceReactionSamples,
        unusableSamples: counters.nonPreferenceReactionSamples,
        usableTicks: counters.preferenceReactionTicksTotal,
        unusableTicks: counters.nonPreferenceReactionTicksTotal,
      },
      reclassifiedTotal: counters.reclassifiedTotal,
    });
  }

  function memorySnapshot() {
    const live = !state.disposed;
    const retained = live ? state.windows.size : 0;
    const identityUnits = live ? state.retainedIdentityUnits : 0;
    const identityBytes = identityUnits * 2;
    const retainedDenseBytes = retained * WINDOW_LIMITS.denseRecordBytes;
    const estimatedBytes = retainedDenseBytes + identityBytes;
    return deepFreeze({
      denseRecordBytes: WINDOW_LIMITS.denseRecordBytes,
      identityCodeUnits: identityUnits,
      identityBytes,
      retainedDenseBytes,
      estimatedBytes,
      ceilingBytes,
      budgetBytes: WINDOW_LIMITS.budgetBytes,
      withinBudget: ceilingBytes <= WINDOW_LIMITS.budgetBytes,
    });
  }

  function stats() {
    const live = !state.disposed;
    const retained = live ? state.windows.size : 0;
    const identityUnits = live ? state.retainedIdentityUnits : 0;
    const estimatedBytes = retained * WINDOW_LIMITS.denseRecordBytes + identityUnits * 2;
    const counters = state.counters;
    return deepFreeze({
      version: OPPORTUNITIES_VERSION,
      schemaVersion: OPPORTUNITIES_SCHEMA_VERSION,
      units: OPPORTUNITIES_UNITS,
      tickHz: OPPORTUNITIES_TICK_HZ,
      fixedDt: OPPORTUNITIES_FIXED_DT,
      maxWindows: config.maxWindows,
      retained,
      identityUnits,
      estimatedBytes,
      ceilingBytes,
      budgetBytes: WINDOW_LIMITS.budgetBytes,
      withinBudget: ceilingBytes <= WINDOW_LIMITS.budgetBytes,
      disposed: state.disposed,
      counters: deepFreeze({
        admittedTotal: counters.admittedTotal,
        retiredTotal: counters.retiredTotal,
        refusedTotal: counters.refusedTotal,
        reclassifiedTotal: counters.reclassifiedTotal,
        reactionWindowsOpened: counters.reactionWindowsOpened,
        reactionSamples: counters.reactionSamples,
        refusedResponses: counters.refusedResponses,
        preferenceReactionSamples: counters.preferenceReactionSamples,
        nonPreferenceReactionSamples: counters.nonPreferenceReactionSamples,
        reactionTicksTotal: counters.reactionTicksTotal,
        preferenceReactionTicksTotal: counters.preferenceReactionTicksTotal,
        nonPreferenceReactionTicksTotal: counters.nonPreferenceReactionTicksTotal,
        refusalReasons: copyCountMap(counters.refusalReasons, REACTION_REASON_VALUES),
        byLabel: copyCountMap(counters.byLabel, LABEL_KEYS),
      }),
      denominators: getDenominators(),
      lastRefusal: state.lastRefusal,
      lastReactionRefusal: state.lastReactionRefusal,
      memory: memorySnapshot(),
    });
  }

  function readModel(options) {
    let includeRecords = true;
    if (options !== undefined) {
      const inspected = inspectPlainRecord(options, ELIGIBILITY_REASONS);
      if (!inspected.ok) {
        throw makeConfigError('readModel options must be a plain object', ELIGIBILITY_REASONS.INVALID_OPTIONS, TypeError);
      }
      for (const name of inspected.names) {
        if (name !== 'includeRecords') {
          throw makeConfigError(`unknown readModel option "${name}"`, ELIGIBILITY_REASONS.UNKNOWN_FIELD, TypeError);
        }
      }
      if (inspected.fields.has('includeRecords')) {
        includeRecords = inspected.fields.get('includeRecords');
        if (typeof includeRecords !== 'boolean') {
          throw makeConfigError('includeRecords must be boolean', ELIGIBILITY_REASONS.INVALID_OPTIONS, TypeError);
        }
      }
    }
    const denominators = getDenominators();
    const live = !state.disposed;
    const retained = live ? state.windows.size : 0;
    const records = includeRecords ? listRetained() : Object.freeze([]);
    const identityUnits = live ? state.retainedIdentityUnits : 0;
    const estimatedBytes = retained * WINDOW_LIMITS.denseRecordBytes + identityUnits * 2;
    return deepFreeze({
      version: OPPORTUNITIES_VERSION,
      schemaVersion: OPPORTUNITIES_SCHEMA_VERSION,
      units: OPPORTUNITIES_UNITS,
      tickHz: OPPORTUNITIES_TICK_HZ,
      fixedDt: OPPORTUNITIES_FIXED_DT,
      kind: 'eligibility-windows',
      limits: {
        maxWindows: config.maxWindows,
        denseRecordBytes: WINDOW_LIMITS.denseRecordBytes,
        identityCodeUnits: WINDOW_LIMITS.identityCodeUnits,
        derivedRecordCeilingBytes: WINDOW_LIMITS.derivedRecordCeilingBytes,
        defaultCeilingBytes: WINDOW_LIMITS.defaultCeilingBytes,
        maxCeilingBytes: WINDOW_LIMITS.maxCeilingBytes,
        ceilingBytes,
        budgetBytes: WINDOW_LIMITS.budgetBytes,
        maxCauses: WINDOW_LIMITS.maxCauses,
        maxConfiguredCeilingWithinBudget: ceilingBytes <= WINDOW_LIMITS.budgetBytes,
      },
      denominators,
      availability: buildEligibilityAvailability(denominators),
      recordCount: retained,
      records,
      identityUnits,
      estimatedBytes,
      memory: memorySnapshot(),
      disposed: state.disposed,
    });
  }

  function dispose() {
    if (state.disposed) {
      return deepFreeze({ ok: true, disposed: true, alreadyDisposed: true, clearedRetained: 0 });
    }
    const clearedRetained = state.windows.size;
    state.windows.clear();
    state.retainedIdentityUnits = 0;
    state.disposed = true;
    return deepFreeze({ ok: true, disposed: true, alreadyDisposed: false, clearedRetained });
  }

  return Object.freeze({
    get config() { return config; },
    get maxWindows() { return config.maxWindows; },
    get disposed() { return state.disposed; },
    observe,
    respond,
    getWindow,
    listRetained,
    getDenominators,
    stats,
    getStats: stats,
    readModel,
    dispose,
  });
}

/* -------------------------------------------------------------------------- */
/* Pure combined read model                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Build a pure combined read model from an opportunity registry and/or an
 * eligibility-window registry. Returns a deeply frozen value containing bounded
 * retained records (or none with `includeRecords: false`), cumulative
 * denominators, per-kind/eligibility availability metrics and configured
 * limits; unavailable metrics are `UNAVAILABLE` with `value: null` and a closed
 * reason, never fabricated zeros. No renderer, HUD or clock is consulted.
 */
export function buildOpportunityReadModel(sources = {}) {
  const inspected = inspectPlainRecord(sources, OPPORTUNITY_REASONS);
  if (!inspected.ok) {
    throw makeConfigError('read-model sources must be a plain object', OPPORTUNITY_REASONS.INVALID_OPTIONS, TypeError);
  }
  const allowed = ['opportunities', 'windows', 'includeRecords'];
  for (const name of inspected.names) {
    if (!allowed.includes(name)) {
      throw makeConfigError(`unknown read-model source "${name}"`, OPPORTUNITY_REASONS.UNKNOWN_FIELD, TypeError);
    }
  }
  let includeRecords = true;
  if (inspected.fields.has('includeRecords')) {
    includeRecords = inspected.fields.get('includeRecords');
    if (typeof includeRecords !== 'boolean') {
      throw makeConfigError('includeRecords must be boolean', OPPORTUNITY_REASONS.INVALID_OPTIONS, TypeError);
    }
  }
  const readSource = (source, label) => {
    if (source === null || source === undefined) return null;
    if ((typeof source !== 'object' && typeof source !== 'function') || typeof source.readModel !== 'function') {
      throw makeConfigError(`${label} must provide readModel()`, OPPORTUNITY_REASONS.INVALID_OPTIONS, TypeError);
    }
    return source.readModel({ includeRecords });
  };
  const opportunityModel = readSource(inspected.fields.get('opportunities'), 'opportunities');
  const eligibilityModel = readSource(inspected.fields.get('windows'), 'windows');
  return deepFreeze({
    version: OPPORTUNITIES_VERSION,
    schemaVersion: OPPORTUNITIES_SCHEMA_VERSION,
    units: OPPORTUNITIES_UNITS,
    tickHz: OPPORTUNITIES_TICK_HZ,
    fixedDt: OPPORTUNITIES_FIXED_DT,
    opportunity: opportunityModel,
    eligibility: eligibilityModel,
    denominators: {
      opportunities: opportunityModel ? opportunityModel.denominators : null,
      eligibility: eligibilityModel ? eligibilityModel.denominators : null,
    },
    availability: {
      opportunities: opportunityModel ? opportunityModel.availability : null,
      eligibility: eligibilityModel ? eligibilityModel.availability : null,
    },
    recordCounts: {
      opportunities: opportunityModel ? opportunityModel.recordCount : 0,
      windows: eligibilityModel ? eligibilityModel.recordCount : 0,
    },
    limits: {
      opportunities: opportunityModel ? opportunityModel.limits : null,
      windows: eligibilityModel ? eligibilityModel.limits : null,
    },
  });
}
