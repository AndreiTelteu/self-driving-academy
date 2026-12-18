/**
 * Pure 8-stage campaign catalog, specialised gate integration and rewards (PBI 332).
 *
 * Invariants: pure CPU ES module with no DOM, renderer, Three.js, wall clock,
 * timers, network or unseeded randomness. The catalog has exactly 8 stable
 * campaign mission IDs in order plus the standalone comfort mission
 * `campaign-5-comfort-ride` in namespace `campaign:comfort` (not a ninth
 * stage). Definitions are versioned and validated through PBI 328
 * `validateMissionDefinition`; objectives, authoritative 120 Hz tick windows,
 * incident budgets, replay policies (CURRENT or SNAPSHOT with snapshotId and
 * scenarioId) and prerequisites are frozen. Stage 8 reuses the real fleet
 * briefing definition contract (43,200-tick six-minute default window and
 * incident budget 0).
 *
 * `createCampaign(options)` composes the real PBI 328 mission tracker and the
 * real PBI 329 mission rewards/unlocks ledger for one namespace and an optional
 * real PBI 329 `PlayerProgress` ledger. A stage is unlocked only after the
 * previous stage completed and its reward settlement succeeded; locked stages
 * cannot be started from HUD, sliders or caller scores (unknown/score/presentation
 * fields are refused, no skip/force-complete API exists). Completion requires
 * both the tracker's real validated-event objectives and the stage gate:
 *   - stage 1 MANUAL_TAXI_RIDE: a real `TAXI` selection observation matched to
 *     a real MANUAL_DROPOFFS fact (selection tick <= dropoff tick);
 *   - stage 2 learning-demonstration-proof-v1: a closed eligible LEARNING
 *     segment with a justified data-supported delta, publication and fleet
 *     activation whose version is observed through a real PROFILE_ACTIVATE
 *     event (`NO_CHANGE`/`REJECTED` never progress);
 *   - stage 3 follow-objective-v1 (`SEPARATED`);
 *   - stage 4 signals-objective-v1 (`PASSED`, real full stops >= 1.5 s, zero
 *     violations) plus a LEARNED_BEHAVIOR inspection observation;
 *   - stage 5 and `campaign-5-comfort-ride` comfort-objective-v1 (`PASSED`);
 *   - stage 6 city-objective-v1 (complete fleet coverage + terminal ride) plus
 *     a matching FLEET_EFFECTS inspection observation;
 *   - stage 7 habit-objective-v1 (`REPLACED`, >= 2 compared versions);
 *   - stage 8 fleet-objective-v1 (`SUCCESS` composite with matching definition
 *     version/attempt and incident budget 0).
 * Specialised evaluators are re-verified through their own gate helpers
 * (`comfortObjectiveGate`, `followObjectiveGate`, `signalsObjectiveGate`,
 * `cityObjectiveGate`, `habitObjectiveGate`, `fleetMissionGate`,
 * `learningDemonstrationGate`); results must be frozen, ok, read-only with zero
 * profile/job/XP side effects. Evidence deadlines expire pending completions;
 * failed attempts are recorded through PBI 329 `recordAttemptFailure` and never
 * erase profiles, XP or already granted rewards. Replayed completions settle
 * through PBI 329 and return `NO_REWARD` without a second grant; a new
 * definition version has a new reward identity. Optional `progress` receives
 * `creditMission` XP rows idempotently from the real granted reward rows.
 *
 * State is bounded (8 stages + standalone, <= 8 attempts per mission, 16
 * evidence rows per kind, 256 journal operations, 8,192 tracker event
 * identities, 4,096 reward identities) and exposes frozen read models, an
 * ordered journal (`SETTLE`/`RESET`) with catalog digest, and verified atomic
 * snapshot/restore over the real tracker/rewards snapshots plus campaign
 * attempts/gates/journal (forged identities, regression, stale ticks and
 * mismatched rows are refused without mutation).
 *
 * Exports: version/schema/limit constants, `CAMPAIGN_MISSION_IDS`,
 * `CAMPAIGN_STAGES`, `CAMPAIGN_DEFINITIONS`, `CAMPAIGN_COMFORT_DEFINITION`,
 * `CAMPAIGN_ALL_DEFINITIONS`, `CAMPAIGN_CATALOG`, `createCampaignCatalog`,
 * `evaluateLearningDemonstration`, `learningDemonstrationGate`,
 * `createCampaign`, `campaignInstanceId`, and closed reason/vocabulary objects.
 */
import { TICK_HZ, FIXED_DT } from './events.js';
import {
  MISSION_EVENT_TYPES,
  MISSION_FAILURE_REASONS,
  MISSION_STATES,
  createMissionDefinition,
  createMissionTracker,
  missionInstanceId,
  validateMissionEvent,
  validateMissionSnapshot,
} from './missions.js';
import {
  MISSION_REWARD_TYPES,
  XP_MICRO_PER_XP,
  createMissionRewards,
  validateMissionRewardsSnapshot,
} from './progress.js';
import {
  COMFORT_OBJECTIVE_SCHEMA,
  comfortObjectiveGate,
} from './missions/comfort-objective.js';
import {
  FOLLOW_OBJECTIVE_SCHEMA,
  followObjectiveGate,
} from './missions/follow-objective.js';
import {
  SIGNALS_OBJECTIVE_SCHEMA,
  signalsObjectiveGate,
} from './missions/signals-objective.js';
import {
  CITY_OBJECTIVE_SCHEMA,
  cityObjectiveGate,
} from './missions/city-objective.js';
import {
  HABIT_OBJECTIVE_SCHEMA,
  habitObjectiveGate,
} from './missions/habit-objective.js';
import {
  FLEET_OBJECTIVE_DEFAULT_WINDOW_TICKS,
  FLEET_OBJECTIVE_SCHEMA,
  fleetMissionGate,
} from './missions/fleet-challenge-objective.js';
import {
  EVALUATOR_DISPLAY_FIELDS,
  EVALUATOR_FORBIDDEN_SCORE_FIELDS,
  EVALUATOR_SIDE_EFFECTS,
  compareIds,
  deepFreeze,
  isBoundedId,
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
} from './missions/common.js';

export const CAMPAIGN_VERSION = '332-campaign-v1';
export const CAMPAIGN_SCHEMA_VERSION = 1;
export const CAMPAIGN_UNITS = 'SI';
export const CAMPAIGN_TICK_HZ = TICK_HZ;
export const CAMPAIGN_FIXED_DT = FIXED_DT;
export const CAMPAIGN_READ_MODEL_SCHEMA = 'campaign-read-model-v1';
export const CAMPAIGN_SNAPSHOT_VERSION = '332-campaign-snapshot-v1';
export const CAMPAIGN_JOURNAL_SCHEMA = 'campaign-journal-v1';
export const CAMPAIGN_NAMESPACE = 'campaign';
export const CAMPAIGN_COMFORT_NAMESPACE = 'campaign:comfort';
export const CAMPAIGN_COMFORT_MISSION_ID = 'campaign-5-comfort-ride';
export const CAMPAIGN_STAGE_COUNT = 8;
export const CAMPAIGN_JOURNAL_LIMIT = 256;
export const CAMPAIGN_MAX_ATTEMPTS_PER_MISSION = 8;

/** Stable campaign stage IDs in order; exactly 8 stages. */
export const CAMPAIGN_MISSION_IDS = Object.freeze([
  'campaign-1-first-taxi',
  'campaign-2-first-demonstration',
  'campaign-3-following-distance',
  'campaign-4-stops-and-signals',
  'campaign-5-passenger',
  'campaign-6-city-copies-you',
  'campaign-7-changing-a-habit',
  'campaign-8-fleet-challenge',
]);

export const CAMPAIGN_GATE_KINDS = Object.freeze({
  MANUAL_TAXI_RIDE: 'MANUAL_TAXI_RIDE',
  EVALUATOR: 'EVALUATOR',
});

export const CAMPAIGN_INSPECTION_TARGETS = Object.freeze({
  LEARNED_BEHAVIOR: 'LEARNED_BEHAVIOR',
  FLEET_EFFECTS: 'FLEET_EFFECTS',
});

export const CAMPAIGN_EVIDENCE_LIMITS = Object.freeze({
  selections: 16,
  dropoffs: 16,
  activations: 16,
  inspections: 16,
  attemptsPerMission: 8,
});

export const CAMPAIGN_LIMITS = Object.freeze({
  stages: 8,
  journalOperations: 256,
  attemptsPerMission: 8,
  evidenceRowsPerKind: 16,
  maxRewardIdentities: 4096,
  identityCodeUnits: 256,
  idCodeUnits: 256,
  namespaceCodeUnits: 128,
  definitionVersion: Number.MAX_SAFE_INTEGER,
});

export const CAMPAIGN_REASONS = Object.freeze({
  OK: 'OK',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_ID: 'INVALID_ID',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  FUTURE_TICK: 'FUTURE_TICK',
  TICK_MISMATCH: 'TICK_MISMATCH',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_NAMESPACE: 'INVALID_NAMESPACE',
  INVALID_MISSION_ID: 'INVALID_MISSION_ID',
  INVALID_DEFINITION_VERSION: 'INVALID_DEFINITION_VERSION',
  MISSION_NOT_FOUND: 'MISSION_NOT_FOUND',
  STAGE_NOT_FOUND: 'STAGE_NOT_FOUND',
  STAGE_LOCKED: 'STAGE_LOCKED',
  STAGE_ACTIVE: 'STAGE_ACTIVE',
  STAGE_AWAITING_GATE: 'STAGE_AWAITING_GATE',
  STAGE_ALREADY_STARTED: 'STAGE_ALREADY_STARTED',
  STAGE_ALREADY_COMPLETED: 'STAGE_ALREADY_COMPLETED',
  STAGE_NOT_ACTIVE: 'STAGE_NOT_ACTIVE',
  REPLAY_REQUIRED: 'REPLAY_REQUIRED',
  INSTANCE_NOT_FOUND: 'INSTANCE_NOT_FOUND',
  INSTANCE_NOT_ACTIVE: 'INSTANCE_NOT_ACTIVE',
  INSTANCE_ALREADY_ACTIVE: 'INSTANCE_ALREADY_ACTIVE',
  INSTANCE_NOT_TERMINAL: 'INSTANCE_NOT_TERMINAL',
  ATTEMPT_LIMIT: 'ATTEMPT_LIMIT',
  NO_ACTIVE_ATTEMPT: 'NO_ACTIVE_ATTEMPT',
  OUTSIDE_WINDOW: 'OUTSIDE_WINDOW',
  NOT_A_TAXI: 'NOT_A_TAXI',
  INVALID_TARGET: 'INVALID_TARGET',
  INVALID_EVALUATION_RESULT: 'INVALID_EVALUATION_RESULT',
  EVALUATOR_SCHEMA_MISMATCH: 'EVALUATOR_SCHEMA_MISMATCH',
  EVALUATOR_NOT_REQUIRED: 'EVALUATOR_NOT_REQUIRED',
  MISSION_BINDING_MISMATCH: 'MISSION_BINDING_MISMATCH',
  DEFINITION_VERSION_MISMATCH: 'DEFINITION_VERSION_MISMATCH',
  ATTEMPT_MISMATCH: 'ATTEMPT_MISMATCH',
  EVALUATOR_MISMATCH: 'EVALUATOR_MISMATCH',
  OUT_OF_ORDER: 'OUT_OF_ORDER',
  GATE_UNSATISFIED: 'GATE_UNSATISFIED',
  GATE_DEADLINE_EXPIRED: 'GATE_DEADLINE_EXPIRED',
  EVALUATION_WINDOW_EXPIRED: 'EVALUATION_WINDOW_EXPIRED',
  SCENARIO_RESET: 'SCENARIO_RESET',
  PLAYER_ABANDONED: 'PLAYER_ABANDONED',
  INCIDENT_BUDGET_EXCEEDED: 'INCIDENT_BUDGET_EXCEEDED',
  ACTIVATION_NOT_OBSERVED: 'ACTIVATION_NOT_OBSERVED',
  REWARD_SETTLEMENT_FAILED: 'REWARD_SETTLEMENT_FAILED',
  STYLE_SCORE_INPUT_REJECTED: 'STYLE_SCORE_INPUT_REJECTED',
  PRESENTATION_INPUT_REJECTED: 'PRESENTATION_INPUT_REJECTED',
  PROOF_INVALID: 'PROOF_INVALID',
  PROOF_CONTRADICTION: 'PROOF_CONTRADICTION',
  PROFILE_MISMATCH: 'PROFILE_MISMATCH',
  BASE_VERSION_MISMATCH: 'BASE_VERSION_MISMATCH',
  VERSION_MISMATCH: 'VERSION_MISMATCH',
  UNSUPPORTED_DELTA: 'UNSUPPORTED_DELTA',
  MISSING_CHANGES: 'MISSING_CHANGES',
  INVALID_CHANGES: 'INVALID_CHANGES',
  UNSUPPORTED_CHANGE: 'UNSUPPORTED_CHANGE',
  DUPLICATE_CHANGE_KEY: 'DUPLICATE_CHANGE_KEY',
  SNAPSHOT_INVALID: 'SNAPSHOT_INVALID',
  CATALOG_MISMATCH: 'CATALOG_MISMATCH',
  STALE_SNAPSHOT: 'STALE_SNAPSHOT',
  IDENTITY_MISMATCH: 'IDENTITY_MISMATCH',
  STATE_MISMATCH: 'STATE_MISMATCH',
  REGRESSION: 'REGRESSION',
  SNAPSHOT_LIMIT: 'SNAPSHOT_LIMIT',
  RESET: 'RESET',
  STARTED: 'STARTED',
  REPLAYED: 'REPLAYED',
  ACCEPTED: 'ACCEPTED',
  ABANDONED: 'ABANDONED',
  RESTORED: 'RESTORED',
});

export const LEARNING_DEMONSTRATION_SCHEMA = 'learning-demonstration-proof-v1';
export const LEARNING_DEMONSTRATION_SCHEMA_VERSION = 1;
export const LEARNING_DEMONSTRATION_VERSION = '332-learning-demo-v1';

export const LEARNING_DEMONSTRATION_STATES = Object.freeze({
  ACTIVATED: 'ACTIVATED',
  NOT_PUBLISHED: 'NOT_PUBLISHED',
  NOT_ACTIVATED: 'NOT_ACTIVATED',
  NO_CHANGE: 'NO_CHANGE',
  REJECTED: 'REJECTED',
});

export const LEARNING_DEMONSTRATION_REFUSAL_REASONS = Object.freeze({
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_ID: 'INVALID_ID',
  INVALID_TICK: 'INVALID_TICK',
  OUT_OF_ORDER: 'OUT_OF_ORDER',
  INVALID_SEGMENT: 'INVALID_SEGMENT',
  SEGMENT_NOT_LEARNING: 'SEGMENT_NOT_LEARNING',
  SEGMENT_NOT_ELIGIBLE: 'SEGMENT_NOT_ELIGIBLE',
  SEGMENT_NOT_CLOSED: 'SEGMENT_NOT_CLOSED',
  PROFILE_MISMATCH: 'PROFILE_MISMATCH',
  BASE_VERSION_MISMATCH: 'BASE_VERSION_MISMATCH',
  UNSUPPORTED_DELTA: 'UNSUPPORTED_DELTA',
  MISSING_CHANGES: 'MISSING_CHANGES',
  INVALID_CHANGES: 'INVALID_CHANGES',
  UNSUPPORTED_CHANGE: 'UNSUPPORTED_CHANGE',
  DUPLICATE_CHANGE_KEY: 'DUPLICATE_CHANGE_KEY',
  INVALID_PUBLICATION: 'INVALID_PUBLICATION',
  INVALID_ACTIVATION: 'INVALID_ACTIVATION',
  VERSION_MISMATCH: 'VERSION_MISMATCH',
  PROOF_CONTRADICTION: 'PROOF_CONTRADICTION',
  STYLE_SCORE_INPUT_REJECTED: 'STYLE_SCORE_INPUT_REJECTED',
  PRESENTATION_INPUT_REJECTED: 'PRESENTATION_INPUT_REJECTED',
});

export const CAMPAIGN_EVALUATOR_SCHEMAS = Object.freeze({
  COMFORT: COMFORT_OBJECTIVE_SCHEMA,
  FOLLOW: FOLLOW_OBJECTIVE_SCHEMA,
  SIGNALS: SIGNALS_OBJECTIVE_SCHEMA,
  CITY: CITY_OBJECTIVE_SCHEMA,
  HABIT: HABIT_OBJECTIVE_SCHEMA,
  FLEET: FLEET_OBJECTIVE_SCHEMA,
  LEARNING_DEMONSTRATION: LEARNING_DEMONSTRATION_SCHEMA,
});

const FORBIDDEN_SCORE_SET = new Set(EVALUATOR_FORBIDDEN_SCORE_FIELDS);
const PRESENTATION_SET = new Set(EVALUATOR_DISPLAY_FIELDS);
const FORBIDDEN_SCORE_NAMES = new Set([
  ...EVALUATOR_FORBIDDEN_SCORE_FIELDS,
  'xp', 'reward', 'rewards', 'xpGain', 'profileWrite', 'profileWrites',
  'learningJob', 'learningJobs', 'forceComplete', 'skipStage', 'override',
  'callerScore', 'callerScores', 'style', 'slider', 'sliders',
]);
const PRESENTATION_NAMES = new Set([
  ...EVALUATOR_DISPLAY_FIELDS,
  'hudText', 'hudLabel', 'frame', 'frameCount', 'fps', 'cameraMode', 'renderer',
]);

const HEX_16 = /^[0-9a-f]{16}$/;

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                             */
/* -------------------------------------------------------------------------- */

class CampaignValidationError extends Error {
  constructor(message, reason, field) {
    super(`${message} (${reason})${field ? `: ${field}` : ''}`);
    this.name = 'CampaignValidationError';
    this.reason = reason;
    if (field !== undefined) this.field = field;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function inspectPlainRecord(value) {
  if (!isPlainObject(value)) {
    return { ok: false, reason: CAMPAIGN_REASONS.NON_PLAIN_OBJECT, field: null };
  }
  let names;
  try {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      return { ok: false, reason: CAMPAIGN_REASONS.SYMBOL_FIELD, field: null };
    }
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: CAMPAIGN_REASONS.NON_PLAIN_OBJECT, field: null };
  }
  const fields = new Map();
  for (const name of names) {
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: CAMPAIGN_REASONS.NON_PLAIN_OBJECT, field: name };
    }
    if (!descriptor) continue;
    if (descriptor.get || descriptor.set) {
      return { ok: false, reason: CAMPAIGN_REASONS.ACCESSOR_FIELD, field: name };
    }
    if (!descriptor.enumerable) {
      return { ok: false, reason: CAMPAIGN_REASONS.NON_ENUMERABLE_FIELD, field: name };
    }
    fields.set(name, descriptor.value);
  }
  return { ok: true, fields, names };
}

function refuse(reason, extras) {
  const out = { ok: false, status: 'REFUSED', reason };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return deepFreeze(out);
}

function allow(extras) {
  const out = { ok: true, status: 'OK', reason: null };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return deepFreeze(out);
}

function validateInputRecord(raw, allowedKeys, requiredKeys, label = 'input') {
  if (raw === undefined) {
    if (requiredKeys.length > 0) {
      return { ok: false, reason: CAMPAIGN_REASONS.MISSING_FIELD, field: requiredKeys[0] };
    }
    return { ok: true, fields: new Map() };
  }
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, reason: inspected.reason, field: inspected.field ?? label };
  for (const name of inspected.names) {
    if (FORBIDDEN_SCORE_NAMES.has(name)) {
      return { ok: false, reason: CAMPAIGN_REASONS.STYLE_SCORE_INPUT_REJECTED, field: name };
    }
    if (PRESENTATION_NAMES.has(name)) {
      return { ok: false, reason: CAMPAIGN_REASONS.PRESENTATION_INPUT_REJECTED, field: name };
    }
    if (!allowedKeys.includes(name)) {
      return { ok: false, reason: CAMPAIGN_REASONS.UNKNOWN_FIELD, field: name };
    }
  }
  for (const name of requiredKeys) {
    if (!inspected.fields.has(name) || inspected.fields.get(name) === undefined) {
      return { ok: false, reason: CAMPAIGN_REASONS.MISSING_FIELD, field: name };
    }
  }
  return { ok: true, fields: inspected.fields, names: inspected.names };
}

function canonicalStringify(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonical value must be finite');
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (type === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    const parts = [];
    for (let index = 0; index < value.length; index += 1) {
      parts.push(canonicalStringify(value[index]));
    }
    return `[${parts.join(',')}]`;
  }
  if (type === 'object') {
    const keys = Object.keys(value).sort(compareIds);
    const parts = [];
    for (const key of keys) {
      parts.push(`${JSON.stringify(key)}:${canonicalStringify(value[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError('canonical value is not JSON-safe');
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

/** Stable campaign instance identity alias of PBI 328 `missionInstanceId`. */
export function campaignInstanceId(namespace, missionId, attempt) {
  return missionInstanceId(namespace, missionId, attempt);
}


/* -------------------------------------------------------------------------- */
/* Learning demonstration proof evaluator (stage 2 gate)                       */
/* -------------------------------------------------------------------------- */

function proofBase() {
  return {
    schema: LEARNING_DEMONSTRATION_SCHEMA,
    schemaVersion: LEARNING_DEMONSTRATION_SCHEMA_VERSION,
    version: LEARNING_DEMONSTRATION_VERSION,
    readOnly: true,
    profileWrites: 0,
    learningJobs: 0,
    xpWrites: 0,
    fleetWrites: 0,
    sideEffects: EVALUATOR_SIDE_EFFECTS,
    profileId: null,
    baseVersionId: null,
    versionId: null,
    segmentId: null,
    segmentClosedTick: null,
    changeCount: 0,
    changes: [],
    publishedTick: null,
    appliedTick: null,
    vehiclesUpdated: 0,
    observationLinks: [],
  };
}

function proofRefuse(reason, field = null, extras = {}) {
  return deepFreeze({
    ...proofBase(),
    ok: false,
    state: LEARNING_DEMONSTRATION_STATES.REJECTED,
    status: LEARNING_DEMONSTRATION_STATES.REJECTED,
    reason,
    field,
    gate: 'NO_PROGRESS',
    gateReason: reason,
    ...extras,
  });
}

function inspectProofRecord(raw, allowedKeys, requiredKeys, label) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, reason: inspected.reason, field: inspected.field ?? label };
  for (const name of inspected.names) {
    if (FORBIDDEN_SCORE_SET.has(name) || FORBIDDEN_SCORE_NAMES.has(name)) {
      return { ok: false, reason: LEARNING_DEMONSTRATION_REFUSAL_REASONS.STYLE_SCORE_INPUT_REJECTED, field: `${label}.${name}` };
    }
    if (PRESENTATION_SET.has(name) || PRESENTATION_NAMES.has(name)) {
      return { ok: false, reason: LEARNING_DEMONSTRATION_REFUSAL_REASONS.PRESENTATION_INPUT_REJECTED, field: `${label}.${name}` };
    }
    if (!allowedKeys.includes(name)) {
      return { ok: false, reason: LEARNING_DEMONSTRATION_REFUSAL_REASONS.UNKNOWN_FIELD, field: `${label}.${name}` };
    }
  }
  for (const name of requiredKeys) {
    if (!inspected.fields.has(name) || inspected.fields.get(name) === undefined) {
      return { ok: false, reason: LEARNING_DEMONSTRATION_REFUSAL_REASONS.MISSING_FIELD, field: `${label}.${name}` };
    }
  }
  return { ok: true, fields: inspected.fields, names: inspected.names };
}

/**
 * Pure stage-2 gate evaluator: validates a closed LEARNING segment, a
 * data-supported justified parameter delta and its publication/activation in
 * the fleet. `NO_CHANGE`/`REJECTED` or unpublished/unactivated proofs return
 * ok:true with a `NO_PROGRESS` gate; contradictory or malformed facts fail
 * closed with `ok:false`. Never writes profiles, jobs or XP.
 */
export function evaluateLearningDemonstration(raw) {
  const top = inspectProofRecord(
    raw,
    ['segment', 'delta', 'publication', 'activation'],
    ['segment', 'delta', 'publication', 'activation'],
    'input',
  );
  if (!top.ok) return proofRefuse(top.reason, top.field);
  const fields = top.fields;

  const seg = inspectProofRecord(
    fields.get('segment'),
    ['segmentId', 'controlMode', 'learningEligible', 'state', 'closeReason', 'startedTick', 'closedTick', 'profileId', 'baseVersionId'],
    ['segmentId', 'controlMode', 'learningEligible', 'state', 'startedTick', 'closedTick', 'profileId', 'baseVersionId'],
    'segment',
  );
  if (!seg.ok) return proofRefuse(seg.reason, seg.field);
  const sf = seg.fields;
  const segmentId = sf.get('segmentId');
  const profileId = sf.get('profileId');
  const baseVersionId = sf.get('baseVersionId');
  const controlMode = sf.get('controlMode');
  const learningEligible = sf.get('learningEligible');
  const segmentState = sf.get('state');
  const startedTick = sf.get('startedTick');
  const closedTick = sf.get('closedTick');
  if (!isBoundedId(segmentId, 256) || !isBoundedId(profileId, 256) || !isBoundedId(baseVersionId, 256)) {
    return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_ID, 'segment.segmentId');
  }
  if (controlMode !== 'LEARNING') {
    return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.SEGMENT_NOT_LEARNING, 'segment.controlMode');
  }
  if (learningEligible !== true) {
    return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.SEGMENT_NOT_ELIGIBLE, 'segment.learningEligible');
  }
  if (segmentState !== 'CLOSED') {
    return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.SEGMENT_NOT_CLOSED, 'segment.state');
  }
  if (!isNonNegativeSafeInteger(startedTick) || !isNonNegativeSafeInteger(closedTick) || closedTick <= startedTick) {
    return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_TICK, 'segment.closedTick');
  }
  if (sf.has('closeReason') && sf.get('closeReason') !== null) {
    if (!isBoundedId(sf.get('closeReason'), 256)) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_FIELD, 'segment.closeReason');
    }
  }

  const delta = inspectProofRecord(
    fields.get('delta'),
    ['status', 'profileId', 'baseVersionId', 'versionId', 'changes'],
    ['status', 'profileId', 'baseVersionId'],
    'delta',
  );
  if (!delta.ok) return proofRefuse(delta.reason, delta.field);
  const df = delta.fields;
  const deltaStatus = df.get('status');
  const deltaProfileId = df.get('profileId');
  const deltaBaseVersionId = df.get('baseVersionId');
  if (deltaStatus !== 'JUSTIFIED' && deltaStatus !== 'NO_CHANGE' && deltaStatus !== 'REJECTED') {
    return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.UNSUPPORTED_DELTA, 'delta.status');
  }
  if (deltaProfileId !== profileId) {
    return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.PROFILE_MISMATCH, 'delta.profileId');
  }
  if (deltaBaseVersionId !== baseVersionId) {
    return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.BASE_VERSION_MISMATCH, 'delta.baseVersionId');
  }

  const publication = inspectProofRecord(
    fields.get('publication'),
    ['status', 'versionId', 'publishedTick'],
    ['status'],
    'publication',
  );
  if (!publication.ok) return proofRefuse(publication.reason, publication.field);
  const pf = publication.fields;
  const publicationStatus = pf.get('status');
  if (!['PUBLISHED', 'UNPUBLISHED', 'REJECTED'].includes(publicationStatus)) {
    return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_PUBLICATION, 'publication.status');
  }
  let publicationVersionId = pf.has('versionId') ? pf.get('versionId') : null;
  let publishedTick = pf.has('publishedTick') ? pf.get('publishedTick') : null;
  if (publicationStatus === 'PUBLISHED') {
    if (!isBoundedId(publicationVersionId, 256) || !isNonNegativeSafeInteger(publishedTick)) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_PUBLICATION, 'publication');
    }
  } else {
    if (publicationVersionId !== null && publicationVersionId !== undefined) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_PUBLICATION, 'publication.versionId');
    }
    if (publishedTick !== null && publishedTick !== undefined) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_PUBLICATION, 'publication.publishedTick');
    }
    publicationVersionId = null;
    publishedTick = null;
  }

  const activation = inspectProofRecord(
    fields.get('activation'),
    ['status', 'versionId', 'appliedTick', 'vehiclesUpdated'],
    ['status'],
    'activation',
  );
  if (!activation.ok) return proofRefuse(activation.reason, activation.field);
  const af = activation.fields;
  const activationStatus = af.get('status');
  if (!['APPLIED', 'PENDING', 'REJECTED'].includes(activationStatus)) {
    return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_ACTIVATION, 'activation.status');
  }
  let activationVersionId = af.has('versionId') ? af.get('versionId') : null;
  let appliedTick = af.has('appliedTick') ? af.get('appliedTick') : null;
  let vehiclesUpdated = af.has('vehiclesUpdated') ? af.get('vehiclesUpdated') : null;
  if (activationStatus === 'APPLIED') {
    if (!isBoundedId(activationVersionId, 256)
      || !isNonNegativeSafeInteger(appliedTick)
      || !isPositiveSafeInteger(vehiclesUpdated) || vehiclesUpdated > 70) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_ACTIVATION, 'activation');
    }
  } else {
    if (activationVersionId !== null && activationVersionId !== undefined) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_ACTIVATION, 'activation.versionId');
    }
    if (appliedTick !== null && appliedTick !== undefined) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_ACTIVATION, 'activation.appliedTick');
    }
    if (vehiclesUpdated !== null && vehiclesUpdated !== undefined) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_ACTIVATION, 'activation.vehiclesUpdated');
    }
    activationVersionId = null;
    appliedTick = null;
    vehiclesUpdated = 0;
  }

  if (deltaStatus !== 'JUSTIFIED') {
    if (publicationStatus === 'PUBLISHED' || activationStatus === 'APPLIED') {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.PROOF_CONTRADICTION, 'delta.status');
    }
    const problem = df.has('changes') ? df.get('changes') : null;
    if (problem !== null) {
      if (!Array.isArray(problem) || problem.length !== 0) {
        return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_CHANGES, 'delta.changes');
      }
    }
    if (df.has('versionId') && df.get('versionId') !== null) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_CHANGES, 'delta.versionId');
    }
    const state = deltaStatus === 'NO_CHANGE'
      ? LEARNING_DEMONSTRATION_STATES.NO_CHANGE
      : LEARNING_DEMONSTRATION_STATES.REJECTED;
    return deepFreeze({
      ...proofBase(),
      ok: true,
      state,
      status: state,
      reason: deltaStatus,
      gate: 'NO_PROGRESS',
      gateReason: deltaStatus,
      profileId,
      baseVersionId,
      segmentId,
      segmentClosedTick: closedTick,
      profileVersionId: null,
    });
  }

  const deltaVersionId = df.has('versionId') ? df.get('versionId') : null;
  if (!isBoundedId(deltaVersionId, 256) || deltaVersionId === baseVersionId) {
    return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.VERSION_MISMATCH, 'delta.versionId');
  }
  const rawChanges = df.has('changes') ? df.get('changes') : null;
  if (!Array.isArray(rawChanges) || rawChanges.length === 0) {
    return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.MISSING_CHANGES, 'delta.changes');
  }
  if (rawChanges.length > 64) {
    return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_CHANGES, 'delta.changes');
  }
  const changes = [];
  const seenKeys = new Set();
  for (let index = 0; index < rawChanges.length; index += 1) {
    const change = inspectProofRecord(
      rawChanges[index],
      ['key', 'unit', 'oldValue', 'newValue', 'evidenceCount'],
      ['key', 'oldValue', 'newValue', 'evidenceCount'],
      `delta.changes[${index}]`,
    );
    if (!change.ok) return proofRefuse(change.reason, change.field);
    const cf = change.fields;
    const key = cf.get('key');
    if (!isBoundedId(key, 128)) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_ID, `delta.changes[${index}].key`);
    }
    if (seenKeys.has(key)) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.DUPLICATE_CHANGE_KEY, `delta.changes[${index}].key`);
    }
    seenKeys.add(key);
    const oldValue = cf.get('oldValue');
    const newValue = cf.get('newValue');
    const evidenceCount = cf.get('evidenceCount');
    if (typeof oldValue !== 'number' || !Number.isFinite(oldValue)
      || typeof newValue !== 'number' || !Number.isFinite(newValue)) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_CHANGES, `delta.changes[${index}]`);
    }
    if (Math.abs(newValue - oldValue) <= 1e-9) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.UNSUPPORTED_CHANGE, `delta.changes[${index}].newValue`);
    }
    if (!isPositiveSafeInteger(evidenceCount) || evidenceCount > 1000000) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.UNSUPPORTED_CHANGE, `delta.changes[${index}].evidenceCount`);
    }
    let unit = null;
    if (cf.has('unit') && cf.get('unit') !== null) {
      unit = cf.get('unit');
      if (!isBoundedId(unit, 64)) {
        return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.INVALID_FIELD, `delta.changes[${index}].unit`);
      }
    }
    changes.push({ key, unit, oldValue: Object.is(oldValue, -0) ? 0 : oldValue, newValue: Object.is(newValue, -0) ? 0 : newValue, evidenceCount });
  }
  changes.sort((left, right) => compareIds(left.key, right.key));

  let state;
  let gate;
  let reason;
  if (publicationStatus !== 'PUBLISHED') {
    if (activationStatus === 'APPLIED') {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.PROOF_CONTRADICTION, 'activation.status');
    }
    state = LEARNING_DEMONSTRATION_STATES.NOT_PUBLISHED;
    gate = 'NO_PROGRESS';
    reason = 'PUBLICATION_NOT_OBSERVED';
  } else {
    if (publicationVersionId !== deltaVersionId) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.VERSION_MISMATCH, 'publication.versionId');
    }
    if (publishedTick < closedTick) {
      return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.OUT_OF_ORDER, 'publication.publishedTick');
    }
    if (activationStatus !== 'APPLIED') {
      state = LEARNING_DEMONSTRATION_STATES.NOT_ACTIVATED;
      gate = 'NO_PROGRESS';
      reason = 'ACTIVATION_NOT_OBSERVED';
    } else {
      if (activationVersionId !== deltaVersionId) {
        return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.VERSION_MISMATCH, 'activation.versionId');
      }
      if (appliedTick < publishedTick) {
        return proofRefuse(LEARNING_DEMONSTRATION_REFUSAL_REASONS.OUT_OF_ORDER, 'activation.appliedTick');
      }
      state = LEARNING_DEMONSTRATION_STATES.ACTIVATED;
      gate = 'PROGRESS';
      reason = null;
    }
  }
  const observationLinks = state === LEARNING_DEMONSTRATION_STATES.ACTIVATED
    ? Object.freeze([
      Object.freeze({
        type: 'PROFILE_ACTIVATE',
        profileVersionId: deltaVersionId,
        tick: appliedTick,
      }),
    ])
    : Object.freeze([]);
  return deepFreeze({
    ...proofBase(),
    ok: true,
    state,
    status: state,
    reason,
    gate,
    gateReason: gate === 'PROGRESS' ? null : reason,
    profileId,
    baseVersionId,
    versionId: deltaVersionId,
    profileVersionId: deltaVersionId,
    segmentId,
    segmentClosedTick: closedTick,
    changeCount: changes.length,
    changes,
    publishedTick: state === LEARNING_DEMONSTRATION_STATES.ACTIVATED || state === LEARNING_DEMONSTRATION_STATES.NOT_ACTIVATED
      ? publishedTick
      : null,
    appliedTick: state === LEARNING_DEMONSTRATION_STATES.ACTIVATED ? appliedTick : null,
    vehiclesUpdated: state === LEARNING_DEMONSTRATION_STATES.ACTIVATED ? vehiclesUpdated : 0,
    observationLinks,
  });
}

/** Pure stage-2 gate helper: only a validated ACTIVATED proof progresses. */
export function learningDemonstrationGate(result) {
  if (result === null || typeof result !== 'object') {
    return deepFreeze({
      gate: 'NO_PROGRESS',
      reason: 'INVALID_RESULT',
      completed: false,
      state: null,
      versionId: null,
    });
  }
  const completed = result.ok === true
    && result.schema === LEARNING_DEMONSTRATION_SCHEMA
    && result.schemaVersion === LEARNING_DEMONSTRATION_SCHEMA_VERSION
    && result.state === LEARNING_DEMONSTRATION_STATES.ACTIVATED
    && result.gate === 'PROGRESS'
    && isBoundedId(result.versionId, 256)
    && isPositiveSafeInteger(result.changeCount)
    && result.changeCount > 0;
  let reason = null;
  if (!completed) {
    reason = result.ok === true
      ? (result.gateReason ?? result.reason ?? result.state ?? 'NOT_ACTIVATED')
      : (result.reason ?? 'INVALID_RESULT');
  }
  return deepFreeze({
    gate: completed ? 'PROGRESS' : 'NO_PROGRESS',
    reason,
    completed,
    state: typeof result.state === 'string' ? result.state : null,
    versionId: typeof result.versionId === 'string' ? result.versionId : null,
  });
}

const EVALUATOR_GATES = Object.freeze({
  [COMFORT_OBJECTIVE_SCHEMA]: comfortObjectiveGate,
  [FOLLOW_OBJECTIVE_SCHEMA]: followObjectiveGate,
  [SIGNALS_OBJECTIVE_SCHEMA]: signalsObjectiveGate,
  [CITY_OBJECTIVE_SCHEMA]: cityObjectiveGate,
  [HABIT_OBJECTIVE_SCHEMA]: habitObjectiveGate,
  [FLEET_OBJECTIVE_SCHEMA]: fleetMissionGate,
  [LEARNING_DEMONSTRATION_SCHEMA]: learningDemonstrationGate,
});

/* -------------------------------------------------------------------------- */
/* Catalog                                                                     */
/* -------------------------------------------------------------------------- */

const CURRENT_REPLAY = Object.freeze({ profileSource: 'CURRENT', snapshotId: null, scenarioId: null });

function stageSpecs() {
  const xp = (amount) => [{ rewardId: 'xp', type: MISSION_REWARD_TYPES.XP, amountMicroXp: amount * XP_MICRO_PER_XP }];
  return [
    {
      stage: 1,
      missionId: CAMPAIGN_MISSION_IDS[0],
      titleKey: 'campaign.stage.1.title',
      descriptionKey: 'campaign.stage.1.description',
      objectives: [{ objectiveId: 'stage1-manual-dropoff', type: 'MANUAL_DROPOFFS', target: 1, mode: 'MANUAL' }],
      rewards: xp(100),
      replay: CURRENT_REPLAY,
      windowTicks: 14400,
      incidentBudget: 3,
      prerequisites: [],
      gate: { kind: CAMPAIGN_GATE_KINDS.MANUAL_TAXI_RIDE, schema: null, inspectionTarget: null },
    },
    {
      stage: 2,
      missionId: CAMPAIGN_MISSION_IDS[1],
      titleKey: 'campaign.stage.2.title',
      descriptionKey: 'campaign.stage.2.description',
      objectives: [{ objectiveId: 'stage2-profile-activation', type: 'LEARNING_ACTIVATIONS', target: 1 }],
      rewards: xp(150),
      replay: CURRENT_REPLAY,
      windowTicks: 86400,
      incidentBudget: 3,
      prerequisites: [CAMPAIGN_MISSION_IDS[0]],
      gate: { kind: CAMPAIGN_GATE_KINDS.EVALUATOR, schema: LEARNING_DEMONSTRATION_SCHEMA, inspectionTarget: null },
    },
    {
      stage: 3,
      missionId: CAMPAIGN_MISSION_IDS[2],
      titleKey: 'campaign.stage.3.title',
      descriptionKey: 'campaign.stage.3.description',
      objectives: [{ objectiveId: 'stage3-distinct-versions', type: 'DISTINCT_PROFILE_VERSIONS', target: 2 }],
      rewards: xp(200),
      replay: { profileSource: 'SNAPSHOT', snapshotId: 'campaign-3-following-profile-snapshot', scenarioId: 'follow-authored-scenarios-v1' },
      windowTicks: 86400,
      incidentBudget: 2,
      prerequisites: [CAMPAIGN_MISSION_IDS[1]],
      gate: { kind: CAMPAIGN_GATE_KINDS.EVALUATOR, schema: FOLLOW_OBJECTIVE_SCHEMA, inspectionTarget: null },
    },
    {
      stage: 4,
      missionId: CAMPAIGN_MISSION_IDS[3],
      titleKey: 'campaign.stage.4.title',
      descriptionKey: 'campaign.stage.4.description',
      objectives: [{ objectiveId: 'stage4-full-stops', type: 'FULL_STOPS', target: 2, threshold: 1.5 }],
      rewards: xp(200),
      replay: CURRENT_REPLAY,
      windowTicks: 86400,
      incidentBudget: 2,
      prerequisites: [CAMPAIGN_MISSION_IDS[2]],
      gate: {
        kind: CAMPAIGN_GATE_KINDS.EVALUATOR,
        schema: SIGNALS_OBJECTIVE_SCHEMA,
        inspectionTarget: CAMPAIGN_INSPECTION_TARGETS.LEARNED_BEHAVIOR,
      },
    },
    {
      stage: 5,
      missionId: CAMPAIGN_MISSION_IDS[4],
      titleKey: 'campaign.stage.5.title',
      descriptionKey: 'campaign.stage.5.description',
      objectives: [{ objectiveId: 'stage5-passenger-dropoff', type: 'DROPOFFS', target: 1 }],
      rewards: xp(200),
      replay: CURRENT_REPLAY,
      windowTicks: 28800,
      incidentBudget: 2,
      prerequisites: [CAMPAIGN_MISSION_IDS[3]],
      gate: { kind: CAMPAIGN_GATE_KINDS.EVALUATOR, schema: COMFORT_OBJECTIVE_SCHEMA, inspectionTarget: null },
    },
    {
      stage: 6,
      missionId: CAMPAIGN_MISSION_IDS[5],
      titleKey: 'campaign.stage.6.title',
      descriptionKey: 'campaign.stage.6.description',
      objectives: [{ objectiveId: 'stage6-style-activation', type: 'LEARNING_ACTIVATIONS', target: 1 }],
      rewards: xp(250),
      replay: CURRENT_REPLAY,
      windowTicks: 86400,
      incidentBudget: 2,
      prerequisites: [CAMPAIGN_MISSION_IDS[4]],
      gate: {
        kind: CAMPAIGN_GATE_KINDS.EVALUATOR,
        schema: CITY_OBJECTIVE_SCHEMA,
        inspectionTarget: CAMPAIGN_INSPECTION_TARGETS.FLEET_EFFECTS,
      },
    },
    {
      stage: 7,
      missionId: CAMPAIGN_MISSION_IDS[6],
      titleKey: 'campaign.stage.7.title',
      descriptionKey: 'campaign.stage.7.description',
      objectives: [{ objectiveId: 'stage7-distinct-versions', type: 'DISTINCT_PROFILE_VERSIONS', target: 2 }],
      rewards: xp(250),
      replay: { profileSource: 'SNAPSHOT', snapshotId: 'campaign-7-habit-base-snapshot', scenarioId: 'habit-history-v1' },
      windowTicks: 86400,
      incidentBudget: 2,
      prerequisites: [CAMPAIGN_MISSION_IDS[5]],
      gate: { kind: CAMPAIGN_GATE_KINDS.EVALUATOR, schema: HABIT_OBJECTIVE_SCHEMA, inspectionTarget: null },
    },
    {
      stage: 8,
      missionId: CAMPAIGN_MISSION_IDS[7],
      titleKey: 'campaign.stage.8.title',
      descriptionKey: 'campaign.stage.8.description',
      objectives: [{ objectiveId: 'stage8-served-dropoff', type: 'DROPOFFS', target: 1 }],
      rewards: xp(300),
      replay: CURRENT_REPLAY,
      windowTicks: FLEET_OBJECTIVE_DEFAULT_WINDOW_TICKS,
      incidentBudget: 0,
      prerequisites: [CAMPAIGN_MISSION_IDS[6]],
      gate: { kind: CAMPAIGN_GATE_KINDS.EVALUATOR, schema: FLEET_OBJECTIVE_SCHEMA, inspectionTarget: null },
    },
  ];
}

function comfortSpec() {
  return {
    missionId: CAMPAIGN_COMFORT_MISSION_ID,
    titleKey: 'campaign.comfort.title',
    descriptionKey: 'campaign.comfort.description',
    objectives: [{ objectiveId: 'comfort-ride-dropoff', type: 'DROPOFFS', target: 1 }],
    rewards: [{ rewardId: 'xp', type: MISSION_REWARD_TYPES.XP, amountMicroXp: 150 * XP_MICRO_PER_XP }],
    replay: CURRENT_REPLAY,
    windowTicks: 28800,
    incidentBudget: 2,
    prerequisites: [],
    gate: { kind: CAMPAIGN_GATE_KINDS.EVALUATOR, schema: COMFORT_OBJECTIVE_SCHEMA, inspectionTarget: null },
  };
}

function buildRawDefinition(spec, definitionVersion) {
  return {
    missionId: spec.missionId,
    definitionVersion,
    titleKey: spec.titleKey,
    descriptionKey: spec.descriptionKey,
    objectives: spec.objectives.map((objective) => ({ ...objective })),
    rewards: spec.rewards.map((reward) => ({ ...reward })),
    replay: { ...spec.replay },
    windowTicks: spec.windowTicks,
    incidentBudget: spec.incidentBudget,
    prerequisites: [...spec.prerequisites],
  };
}

function validateCatalogOptions(options) {
  const inspected = inspectPlainRecord(options);
  if (!inspected.ok) {
    throw new CampaignValidationError('campaign catalog options must be a plain object', inspected.reason, inspected.field);
  }
  for (const name of inspected.names) {
    if (name !== 'definitionVersion') {
      throw new CampaignValidationError(`unknown campaign catalog option "${name}"`, CAMPAIGN_REASONS.UNKNOWN_FIELD, name);
    }
  }
  let definitionVersion = 1;
  if (inspected.fields.has('definitionVersion')) {
    definitionVersion = inspected.fields.get('definitionVersion');
    if (!isPositiveSafeInteger(definitionVersion)) {
      throw new CampaignValidationError(
        'definitionVersion must be a positive safe integer',
        CAMPAIGN_REASONS.INVALID_DEFINITION_VERSION,
        'definitionVersion',
      );
    }
  }
  return definitionVersion;
}

/**
 * Build the validated immutable campaign catalog for one definition version.
 * The 8 campaign stages stay in fixed order; `comfort` holds the standalone
 * `campaign-5-comfort-ride` definition in namespace `campaign:comfort`.
 */
export function createCampaignCatalog(options = {}) {
  const versionForSpecs = validateCatalogOptions(options);
  const stages = stageSpecs().map((spec) => {
    let definition;
    try {
      definition = createMissionDefinition(buildRawDefinition(spec, versionForSpecs));
    } catch (error) {
      throw new CampaignValidationError('invalid campaign definition', error.reason ?? CAMPAIGN_REASONS.MISSION_NOT_FOUND, error.field);
    }
    return deepFreeze({
      stage: spec.stage,
      missionId: spec.missionId,
      definitionVersion: versionForSpecs,
      titleKey: spec.titleKey,
      descriptionKey: spec.descriptionKey,
      definition,
      gate: { ...spec.gate },
    });
  });
  const cSpec = comfortSpec();
  let comfortDefinition;
  try {
    comfortDefinition = createMissionDefinition(buildRawDefinition(cSpec, versionForSpecs));
  } catch (error) {
    throw new CampaignValidationError('invalid comfort definition', error.reason ?? CAMPAIGN_REASONS.MISSION_NOT_FOUND, error.field);
  }
  const comfort = deepFreeze({
    stage: null,
    comfort: true,
    missionId: CAMPAIGN_COMFORT_MISSION_ID,
    namespace: CAMPAIGN_COMFORT_NAMESPACE,
    definitionVersion: versionForSpecs,
    titleKey: cSpec.titleKey,
    descriptionKey: cSpec.descriptionKey,
    definition: comfortDefinition,
    gate: { ...cSpec.gate },
  });
  const campaignDefinitions = Object.freeze(stages.map((stage) => stage.definition));
  const definitions = Object.freeze([...campaignDefinitions, comfortDefinition]);
  const probe = createMissionTracker({ definitions, namespace: CAMPAIGN_NAMESPACE });
  const digest = probe.catalogDigest;
  return deepFreeze({
    version: CAMPAIGN_VERSION,
    schemaVersion: CAMPAIGN_SCHEMA_VERSION,
    definitionVersion: versionForSpecs,
    namespace: CAMPAIGN_NAMESPACE,
    comfortNamespace: CAMPAIGN_COMFORT_NAMESPACE,
    stageCount: CAMPAIGN_STAGE_COUNT,
    missionIds: CAMPAIGN_MISSION_IDS,
    stages,
    campaignDefinitions,
    comfort,
    comfortDefinition,
    definitions,
    digest,
  });
}

export const CAMPAIGN_CATALOG = createCampaignCatalog();
export const CAMPAIGN_STAGES = CAMPAIGN_CATALOG.stages;
export const CAMPAIGN_DEFINITIONS = CAMPAIGN_CATALOG.campaignDefinitions;
export const CAMPAIGN_COMFORT_DEFINITION = CAMPAIGN_CATALOG.comfortDefinition;
export const CAMPAIGN_ALL_DEFINITIONS = CAMPAIGN_CATALOG.definitions;

/* -------------------------------------------------------------------------- */
/* Campaign controller                                                         */
/* -------------------------------------------------------------------------- */

const CAMPAIGN_COUNTER_KEYS = Object.freeze([
  'ticksAdvanced', 'eventsIngested', 'eventsAccepted', 'attemptsStarted',
  'attemptsReplayed', 'attemptsFailed', 'gateDeadlineFailures', 'settlements',
  'replaysSettledWithoutReward', 'awardsGranted', 'selectionsObserved',
  'inspectionsObserved', 'evaluationsRecorded', 'evaluationsRejected',
  'abandons', 'resets', 'snapshotsRestored', 'snapshotsRejected',
  'settlementErrors',
]);

function createCampaignCounters() {
  const counters = {};
  for (const key of CAMPAIGN_COUNTER_KEYS) counters[key] = 0;
  return counters;
}

function cloneCampaignCounters(source) {
  const out = {};
  for (const key of CAMPAIGN_COUNTER_KEYS) out[key] = source[key];
  return out;
}

function appendBounded(list, value, limit) {
  list.push(value);
  while (list.length > limit) list.shift();
  return list;
}


function failureReasonMatches(value) {
  return value === MISSION_FAILURE_REASONS.EVALUATION_WINDOW_EXPIRED
    || value === MISSION_FAILURE_REASONS.INCIDENT_BUDGET_EXCEEDED
    || value === MISSION_FAILURE_REASONS.SCENARIO_RESET
    || value === MISSION_FAILURE_REASONS.PLAYER_ABANDONED
    || value === CAMPAIGN_REASONS.GATE_DEADLINE_EXPIRED;
}

/**
 * Create the pure campaign controller. Options accept `{ namespace?, tick?,
 * definitionVersion?, progress? }`; `progress` is an optional real PBI 329
 * PlayerProgress ledger receiving idempotent `creditMission` XP rows from
 * granted reward rows. Unknown options throw `CampaignValidationError`.
 */
export function createCampaign(options = {}) {
  const inspectedOptions = inspectPlainRecord(options);
  if (!inspectedOptions.ok) {
    throw new CampaignValidationError('campaign options must be a plain object', inspectedOptions.reason, inspectedOptions.field);
  }
  for (const name of inspectedOptions.names) {
    if (!['namespace', 'tick', 'definitionVersion', 'progress'].includes(name)) {
      throw new CampaignValidationError(`unknown campaign option "${name}"`, CAMPAIGN_REASONS.INVALID_OPTIONS, name);
    }
  }
  const namespace = inspectedOptions.fields.has('namespace')
    ? inspectedOptions.fields.get('namespace')
    : CAMPAIGN_NAMESPACE;
  if (!isBoundedId(namespace, CAMPAIGN_LIMITS.namespaceCodeUnits)) {
    throw new CampaignValidationError('namespace must be a bounded non-empty identifier', CAMPAIGN_REASONS.INVALID_NAMESPACE, 'namespace');
  }
  if (namespace === CAMPAIGN_COMFORT_NAMESPACE) {
    throw new CampaignValidationError('campaign namespace must differ from the comfort namespace', CAMPAIGN_REASONS.INVALID_NAMESPACE, 'namespace');
  }
  let clock = 0;
  if (inspectedOptions.fields.has('tick')) {
    clock = inspectedOptions.fields.get('tick');
    if (!isNonNegativeSafeInteger(clock)) {
      throw new CampaignValidationError('tick must be a non-negative safe integer', CAMPAIGN_REASONS.INVALID_TICK, 'tick');
    }
  }
  let definitionVersion = 1;
  if (inspectedOptions.fields.has('definitionVersion')) {
    definitionVersion = inspectedOptions.fields.get('definitionVersion');
    if (!isPositiveSafeInteger(definitionVersion)) {
      throw new CampaignValidationError(
        'definitionVersion must be a positive safe integer',
        CAMPAIGN_REASONS.INVALID_DEFINITION_VERSION,
        'definitionVersion',
      );
    }
  }
  let progress = null;
  if (inspectedOptions.fields.has('progress') && inspectedOptions.fields.get('progress') !== null) {
    progress = inspectedOptions.fields.get('progress');
    if (typeof progress !== 'object' || typeof progress.creditMission !== 'function') {
      throw new CampaignValidationError('progress must be a real PlayerProgress ledger', CAMPAIGN_REASONS.INVALID_OPTIONS, 'progress');
    }
  }
  const catalog = definitionVersion === 1 ? CAMPAIGN_CATALOG : createCampaignCatalog({ definitionVersion });
  const tracker = createMissionTracker({ definitions: catalog.definitions, namespace, tick: clock });
  const rewards = createMissionRewards({ tracker, namespace, tick: clock });
  const stageMetaById = new Map(catalog.stages.map((stage) => [stage.missionId, stage]));
  const comfortMeta = catalog.comfort;
  const allMetaById = new Map([...stageMetaById, [CAMPAIGN_COMFORT_MISSION_ID, comfortMeta]]);
  const stageOrderById = new Map(catalog.stages.map((stage) => [stage.missionId, stage.stage]));

  let lastFactTick = clock;
  let records = new Map();
  let attemptIndex = new Map();
  let journalOps = [];
  const counters = createCampaignCounters();

  function metaNamespace(meta) {
    return meta.stage === null ? CAMPAIGN_COMFORT_NAMESPACE : namespace;
  }

  function recordKey(ns, missionId) {
    return `${ns}\u0000${missionId}`;
  }

  function getOrCreateRecord(meta) {
    const ns = metaNamespace(meta);
    const key = recordKey(ns, meta.missionId);
    let record = records.get(key);
    if (!record) {
      record = {
        namespace: ns,
        missionId: meta.missionId,
        meta,
        stageIndex: meta.stage,
        attempts: new Map(),
        completed: false,
        completedTick: null,
      };
      records.set(key, record);
    }
    return record;
  }

  function createAttemptState(record, instance) {
    return {
      attempt: instance.attempt,
      instanceId: instance.instanceId,
      startedTick: instance.startedTick,
      deadlineTick: instance.deadlineTick,
      status: 'ACTIVE',
      failureReason: null,
      closedTick: null,
      failureRecorded: false,
      rewardsFailureTick: null,
      settlementError: null,
      settlement: null,
      gate: {
        selections: [],
        dropoffs: [],
        activations: [],
        inspections: [],
        evaluation: null,
        lastEvaluation: null,
      },
    };
  }

  function latestAttemptInfo(missionId) {
    const meta = allMetaById.get(missionId);
    if (!meta) return { meta: null, ns: null, record: null, instance: null, state: null };
    const ns = metaNamespace(meta);
    const record = records.get(recordKey(ns, missionId)) ?? null;
    const lookup = tracker.getInstance({ missionId, namespace: ns });
    const instance = lookup.ok ? lookup.instance : null;
    const state = instance && record ? (record.attempts.get(instance.attempt) ?? null) : null;
    return { meta, ns, record, instance, state };
  }

  function listLiveAttempts() {
    const out = [];
    const sortedRecords = [...records.values()].sort((a, b) => (
      compareIds(a.namespace, b.namespace) || compareIds(a.missionId, b.missionId)
    ));
    for (const record of sortedRecords) {
      const lookup = tracker.getInstance({ missionId: record.missionId, namespace: record.namespace });
      if (!lookup.ok || !lookup.instance) continue;
      const instance = lookup.instance;
      const state = record.attempts.get(instance.attempt);
      if (!state) continue;
      if (state.status !== 'ACTIVE' && state.status !== 'AWAITING_GATE') continue;
      if (state.instanceId !== instance.instanceId) continue;
      out.push({ record, state, instance });
    }
    return out;
  }

  function instanceForRecord(record, state) {
    const lookup = tracker.getInstance({ missionId: record.missionId, namespace: record.namespace });
    if (!lookup.ok || !lookup.instance) return null;
    if (lookup.instance.instanceId !== state.instanceId) return null;
    return lookup.instance;
  }

  function appendJournal(operation) {
    journalOps.push(deepFreeze(operation));
    while (journalOps.length > CAMPAIGN_JOURNAL_LIMIT) journalOps.shift();
  }

  function checkFactTick(tick) {
    if (!isNonNegativeSafeInteger(tick)) return { ok: false, reason: CAMPAIGN_REASONS.INVALID_TICK, field: 'tick' };
    if (tick > clock) return { ok: false, reason: CAMPAIGN_REASONS.FUTURE_TICK, field: 'tick' };
    if (tick < lastFactTick) return { ok: false, reason: CAMPAIGN_REASONS.STALE_TICK, field: 'tick' };
    return { ok: true };
  }

  function markFailed(record, state, reason, closedTick) {
    if (!state) return false;
    if (state.status === 'FAILED' || state.status === 'COMPLETED') return false;
    const closed = isNonNegativeSafeInteger(closedTick) ? closedTick : clock;
    state.status = 'FAILED';
    state.failureReason = reason;
    state.closedTick = closed;
    const failTick = Math.max(closed, rewards.tick);
    const recorded = rewards.recordAttemptFailure({
      missionId: record.missionId,
      namespace: record.namespace,
      attempt: state.attempt,
      tick: failTick,
    });
    if (recorded.ok) {
      state.failureRecorded = true;
      state.rewardsFailureTick = recorded.tick ?? failTick;
    } else {
      state.failureRecorded = false;
      state.rewardsFailureTick = null;
      state.settlementError = {
        reason: recorded.reason ?? CAMPAIGN_REASONS.REWARD_SETTLEMENT_FAILED,
        field: recorded.field ?? null,
        tick: clock,
      };
    }
    state.settlement = null;
    counters.attemptsFailed += 1;
    return true;
  }

  function checkGate(meta, state, instance) {
    const gateSpec = meta.gate;
    const base = {
      kind: gateSpec.kind,
      schema: gateSpec.schema ?? null,
      inspectionTarget: gateSpec.inspectionTarget ?? null,
      satisfied: false,
      inspectionSatisfied: false,
      reason: null,
    };
    if (!state || !instance) {
      return deepFreeze({ ...base, reason: CAMPAIGN_REASONS.GATE_UNSATISFIED });
    }
    const inWindow = (tick) => isNonNegativeSafeInteger(tick)
      && tick >= instance.startedTick && tick <= instance.deadlineTick;
    if (gateSpec.kind === CAMPAIGN_GATE_KINDS.MANUAL_TAXI_RIDE) {
      let satisfied = false;
      for (const dropoff of state.gate.dropoffs) {
        for (const selection of state.gate.selections) {
          if (selection.vehicleId === dropoff.vehicleId
            && selection.tick <= dropoff.tick
            && inWindow(selection.tick)
            && inWindow(dropoff.tick)) {
            satisfied = true;
            break;
          }
        }
        if (satisfied) break;
      }
      return deepFreeze({
        ...base,
        satisfied,
        reason: satisfied ? null : CAMPAIGN_REASONS.GATE_UNSATISFIED,
      });
    }
    const schema = gateSpec.schema;
    const evaluation = state.gate.evaluation;
    const inspectionTarget = gateSpec.inspectionTarget;
    const inspectionSatisfied = inspectionTarget === null
      ? true
      : state.gate.inspections.some((entry) => entry.target === inspectionTarget && inWindow(entry.tick));
    if (!evaluation || evaluation.schema !== schema || evaluation.gate !== 'PROGRESS') {
      return deepFreeze({
        ...base,
        inspectionSatisfied,
        reason: CAMPAIGN_REASONS.GATE_UNSATISFIED,
      });
    }
    if (!inWindow(evaluation.recordedTick)) {
      return deepFreeze({ ...base, inspectionSatisfied, reason: CAMPAIGN_REASONS.OUTSIDE_WINDOW });
    }
    let reason = null;
    if (schema === LEARNING_DEMONSTRATION_SCHEMA) {
      const activationObserved = isBoundedId(evaluation.versionId, 256)
        && state.gate.activations.some((entry) => entry.versionId === evaluation.versionId && inWindow(entry.tick));
      if (!activationObserved) reason = CAMPAIGN_REASONS.ACTIVATION_NOT_OBSERVED;
      else if (!isNonNegativeSafeInteger(evaluation.segmentClosedTick)
        || evaluation.segmentClosedTick < instance.startedTick) reason = CAMPAIGN_REASONS.OUTSIDE_WINDOW;
      else if (!isNonNegativeSafeInteger(evaluation.publishedTick)
        || !isNonNegativeSafeInteger(evaluation.appliedTick)
        || evaluation.publishedTick < evaluation.segmentClosedTick
        || evaluation.appliedTick < evaluation.publishedTick
        || evaluation.appliedTick > evaluation.recordedTick
        || evaluation.appliedTick > instance.deadlineTick) reason = CAMPAIGN_REASONS.OUT_OF_ORDER;
    } else if (schema === SIGNALS_OBJECTIVE_SCHEMA) {
      if (!inspectionSatisfied) reason = CAMPAIGN_REASONS.GATE_UNSATISFIED;
    } else if (schema === CITY_OBJECTIVE_SCHEMA) {
      if (evaluation.missionId !== meta.missionId) reason = CAMPAIGN_REASONS.MISSION_BINDING_MISMATCH;
      else if (!isBoundedId(evaluation.profileVersionId, 256)) reason = CAMPAIGN_REASONS.INVALID_EVALUATION_RESULT;
      else if (!state.gate.inspections.some((entry) => entry.target === CAMPAIGN_INSPECTION_TARGETS.FLEET_EFFECTS
        && entry.profileVersionId === evaluation.profileVersionId && inWindow(entry.tick))) {
        reason = CAMPAIGN_REASONS.GATE_UNSATISFIED;
      }
    } else if (schema === HABIT_OBJECTIVE_SCHEMA) {
      if (evaluation.missionId !== meta.missionId) reason = CAMPAIGN_REASONS.MISSION_BINDING_MISMATCH;
    } else if (schema === FLEET_OBJECTIVE_SCHEMA) {
      if (evaluation.missionId !== meta.missionId) reason = CAMPAIGN_REASONS.MISSION_BINDING_MISMATCH;
      else if (evaluation.definitionVersion !== meta.definition.definitionVersion) reason = CAMPAIGN_REASONS.DEFINITION_VERSION_MISMATCH;
      else if (evaluation.attemptBinding !== instance.attempt) reason = CAMPAIGN_REASONS.ATTEMPT_MISMATCH;
      else if (evaluation.incidentBudget !== meta.definition.incidentBudget
        || evaluation.windowTicks !== meta.definition.windowTicks) reason = CAMPAIGN_REASONS.EVALUATOR_MISMATCH;
    }
    const satisfied = reason === null && inspectionSatisfied;
    return deepFreeze({
      ...base,
      inspectionSatisfied,
      satisfied,
      reason: satisfied ? null : (reason ?? CAMPAIGN_REASONS.GATE_UNSATISFIED),
    });
  }

  function recordSettlement(record, state, instance, settlement) {
    const grantedRows = settlement.rewardsGranted ?? [];
    const skippedRows = settlement.skippedRewards ?? [];
    const grantedRewardIdentities = grantedRows.map((row) => row.rewardIdentity);
    const grantedRewardIds = grantedRows.map((row) => row.rewardId);
    const skippedRewardIds = skippedRows.map((row) => row.rewardId);
    const xpCredits = [];
    if (progress !== null) {
      for (const row of grantedRows) {
        if (row.kind !== MISSION_REWARD_TYPES.XP) continue;
        const credit = progress.creditMission({
          rewardLedger: rewards,
          rewardIdentity: row.rewardIdentity,
        });
        xpCredits.push({
          rewardIdentity: row.rewardIdentity,
          ok: credit.ok === true,
          status: typeof credit.status === 'string' ? credit.status : (credit.ok ? 'CREDITED' : 'REFUSED'),
          reason: typeof credit.reason === 'string' ? credit.reason : null,
          creditedMicroXp: isNonNegativeSafeInteger(credit.creditedMicroXp) ? credit.creditedMicroXp : 0,
          entryId: isBoundedId(credit.entryId, 1024) ? credit.entryId : null,
        });
      }
    }
    const closedTick = instance.closedTick;
    const summary = {
      status: settlement.status,
      reason: settlement.reason ?? null,
      settledTick: settlement.settledTick ?? clock,
      closedTick,
      rewardIdentities: [...(settlement.rewardIdentities ?? [])],
      grantedRewardIdentities,
      grantedRewardIds,
      skippedRewardIds,
      xpCredits,
    };
    state.status = 'COMPLETED';
    state.failureReason = null;
    state.closedTick = closedTick;
    state.settlement = deepFreeze(summary);
    state.settlementError = null;
    if (!record.completed) {
      record.completed = true;
      record.completedTick = closedTick;
    }
    counters.settlements += 1;
    if (settlement.status === 'NO_REWARD') counters.replaysSettledWithoutReward += 1;
    if (grantedRows.length > 0) counters.awardsGranted += grantedRows.length;
    appendJournal({
      op: 'SETTLE',
      namespace: record.namespace,
      missionId: record.missionId,
      instanceId: state.instanceId,
      definitionVersion: record.meta.definition.definitionVersion,
      attempt: state.attempt,
      closedTick,
      settledTick: summary.settledTick,
      status: settlement.status,
      reason: summary.reason,
      paid: settlement.status === 'SETTLED',
      rewardIdentities: summary.rewardIdentities,
      grantedRewardIdentities: summary.grantedRewardIdentities,
      skippedRewardIds: summary.skippedRewardIds,
    });
    return summary;
  }

  function trySettleAttempt(record, state) {
    if (!state) return { settled: false, status: 'NO_ATTEMPT' };
    if (state.status === 'COMPLETED') {
      return { settled: false, status: 'ALREADY_COMPLETED', settlement: state.settlement };
    }
    if (state.status === 'FAILED') {
      return { settled: false, status: 'FAILED', failureReason: state.failureReason };
    }
    const instance = instanceForRecord(record, state);
    if (!instance) return { settled: false, status: 'INSTANCE_MISSING' };
    if (instance.state === MISSION_STATES.ACTIVE) {
      return { settled: false, status: 'ACTIVE' };
    }
    if (instance.state === MISSION_STATES.FAILED) {
      markFailed(record, state, instance.failureReason ?? CAMPAIGN_REASONS.EVALUATION_WINDOW_EXPIRED, instance.closedTick ?? clock);
      return { settled: false, status: 'FAILED', failureReason: state.failureReason };
    }
    if (state.status === 'ACTIVE') state.status = 'AWAITING_GATE';
    const gate = checkGate(record.meta, state, instance);
    if (!gate.satisfied) {
      return { settled: false, status: 'AWAITING_GATE', gate };
    }
    const settlement = rewards.settle({ missionId: record.missionId, namespace: record.namespace });
    if (!settlement.ok) {
      state.settlementError = {
        reason: settlement.reason ?? CAMPAIGN_REASONS.REWARD_SETTLEMENT_FAILED,
        field: settlement.field ?? null,
        tick: clock,
      };
      counters.settlementErrors += 1;
      return { settled: false, status: 'SETTLEMENT_ERROR', reason: state.settlementError.reason, gate };
    }
    const summary = recordSettlement(record, state, instance, settlement);
    return { settled: true, status: summary.status, settlement: summary, gate };
  }

  function refreshInstances(instanceIds) {
    const settlements = [];
    const failures = [];
    let gate = null;
    const seen = new Set();
    for (const instanceId of instanceIds) {
      if (seen.has(instanceId)) continue;
      seen.add(instanceId);
      const entry = attemptIndex.get(instanceId);
      if (!entry) continue;
      const outcome = trySettleAttempt(entry.record, entry.state);
      if (outcome.gate) gate = outcome.gate;
      if (outcome.settled) {
        settlements.push({
          namespace: entry.record.namespace,
          missionId: entry.record.missionId,
          instanceId: entry.state.instanceId,
          attempt: entry.state.attempt,
          settlement: outcome.settlement,
        });
      } else if (outcome.status === 'FAILED') {
        failures.push({
          namespace: entry.record.namespace,
          missionId: entry.record.missionId,
          instanceId: entry.state.instanceId,
          attempt: entry.state.attempt,
          failureReason: entry.state.failureReason,
          closedTick: entry.state.closedTick,
        });
      }
    }
    return { settlements, failures, gate };
  }

  function processTrackerResult(trackerResult, event) {
    const settlements = [];
    const failures = [];
    if (!trackerResult.ok || trackerResult.accepted !== true) {
      return { settlements, failures };
    }
    const appliedIds = Array.isArray(trackerResult.appliedTo) ? trackerResult.appliedTo : [];
    if (event !== null) {
      lastFactTick = Math.max(lastFactTick, event.tick);
      for (const instanceId of appliedIds) {
        const entry = attemptIndex.get(instanceId);
        if (!entry) continue;
        if (event.type === MISSION_EVENT_TYPES.PROFILE_ACTIVATE) {
          const versionId = event.payload.profileVersionId ?? event.payload.versionId;
          if (isBoundedId(versionId, 256)) {
            appendBounded(entry.state.gate.activations, { versionId, tick: event.tick }, CAMPAIGN_EVIDENCE_LIMITS.activations);
          }
        } else if (event.type === MISSION_EVENT_TYPES.DROPOFF) {
          appendBounded(entry.state.gate.dropoffs, {
            eventId: event.eventId,
            vehicleId: event.payload.vehicleId,
            rideId: event.payload.rideId,
            tick: event.tick,
          }, CAMPAIGN_EVIDENCE_LIMITS.dropoffs);
        }
      }
    }
    const failedEntries = Array.isArray(trackerResult.failed) ? trackerResult.failed : [];
    const failedIds = new Set();
    for (const item of failedEntries) {
      const entry = attemptIndex.get(item.instanceId);
      if (!entry) continue;
      const instance = instanceForRecord(entry.record, entry.state);
      const closedTick = instance && instance.closedTick !== null ? instance.closedTick : (event ? event.tick : clock);
      if (markFailed(entry.record, entry.state, item.reason ?? CAMPAIGN_REASONS.INCIDENT_BUDGET_EXCEEDED, closedTick)) {
        failedIds.add(item.instanceId);
        failures.push({
          namespace: entry.record.namespace,
          missionId: entry.record.missionId,
          instanceId: entry.state.instanceId,
          attempt: entry.state.attempt,
          failureReason: entry.state.failureReason,
          closedTick: entry.state.closedTick,
        });
      }
    }
    const touched = new Set();
    for (const id of appliedIds) {
      if (!failedIds.has(id)) touched.add(id);
    }
    if (Array.isArray(trackerResult.completed)) {
      for (const item of trackerResult.completed) {
        if (!failedIds.has(item.instanceId)) touched.add(item.instanceId);
      }
    }
    const refreshed = refreshInstances([...touched]);
    settlements.push(...refreshed.settlements);
    for (const failure of refreshed.failures) {
      if (!failures.some((row) => row.instanceId === failure.instanceId)) failures.push(failure);
    }
    return { settlements, failures };
  }

  function recordTickOption(fields) {
    if (!fields.has('tick') || fields.get('tick') === undefined) return { ok: true };
    const tick = fields.get('tick');
    if (!isNonNegativeSafeInteger(tick)) return { ok: false, reason: CAMPAIGN_REASONS.INVALID_TICK, field: 'tick' };
    if (tick !== clock) return { ok: false, reason: CAMPAIGN_REASONS.TICK_MISMATCH, field: 'tick' };
    return { ok: true };
  }

  function isStageUnlocked(meta) {
    if (meta.stage === null || meta.stage === 1) return { ok: true };
    const previousId = CAMPAIGN_MISSION_IDS[meta.stage - 2];
    const previousRecord = records.get(recordKey(namespace, previousId));
    if (!previousRecord || previousRecord.completed !== true) {
      return { ok: false, missingPrerequisite: previousId };
    }
    return { ok: true };
  }

  function start(raw) {
    const checked = validateInputRecord(raw, ['missionId', 'tick'], ['missionId'], 'start');
    if (!checked.ok) return refuse(checked.reason, { field: checked.field });
    const fields = checked.fields;
    const missionId = fields.get('missionId');
    if (!isBoundedId(missionId, CAMPAIGN_LIMITS.idCodeUnits)) {
      return refuse(CAMPAIGN_REASONS.INVALID_MISSION_ID, { field: 'missionId' });
    }
    const meta = allMetaById.get(missionId);
    if (!meta) return refuse(CAMPAIGN_REASONS.MISSION_NOT_FOUND, { field: 'missionId' });
    const tickCheck = recordTickOption(fields);
    if (!tickCheck.ok) return refuse(tickCheck.reason, { field: tickCheck.field });
    const ns = metaNamespace(meta);
    if (meta.stage !== null) {
      const unlocked = isStageUnlocked(meta);
      if (!unlocked.ok) {
        return refuse(CAMPAIGN_REASONS.STAGE_LOCKED, {
          missionId,
          stage: meta.stage,
          missingPrerequisite: unlocked.missingPrerequisite,
        });
      }
    }
    const existing = tracker.getInstance({ missionId, namespace: ns });
    if (existing.ok && existing.instance) {
      if (existing.instance.state === MISSION_STATES.ACTIVE) {
        return refuse(CAMPAIGN_REASONS.INSTANCE_ALREADY_ACTIVE, {
          missionId,
          namespace: ns,
          instanceId: existing.instance.instanceId,
          attempt: existing.instance.attempt,
        });
      }
      return refuse(CAMPAIGN_REASONS.REPLAY_REQUIRED, {
        missionId,
        namespace: ns,
        instanceId: existing.instance.instanceId,
        attempt: existing.instance.attempt,
        state: existing.instance.state,
        replayPolicy: existing.instance.replay,
      });
    }
    const key = recordKey(ns, missionId);
    const existingRecord = records.get(key);
    if (existingRecord && existingRecord.attempts.size > 0) {
      return refuse(CAMPAIGN_REASONS.REPLAY_REQUIRED, { missionId, namespace: ns });
    }
    const started = tracker.start({ missionId, namespace: ns });
    if (!started.ok) return deepFreeze({ ...started, missionId, namespace: ns });
    const record = getOrCreateRecord(meta);
    const state = createAttemptState(record, started.instance);
    record.attempts.set(state.attempt, state);
    attemptIndex.set(state.instanceId, { record, state });
    counters.attemptsStarted += 1;
    return deepFreeze({
      ...started,
      namespace: ns,
      stage: meta.stage,
      missionId,
      gate: {
        kind: meta.gate.kind,
        schema: meta.gate.schema ?? null,
        inspectionTarget: meta.gate.inspectionTarget ?? null,
      },
      campaign: {
        unlocked: true,
        completedStages: catalog.stages.filter((stage) => records.get(recordKey(namespace, stage.missionId))?.completed === true).length,
      },
    });
  }

  function replay(raw) {
    const checked = validateInputRecord(raw, ['missionId', 'tick'], ['missionId'], 'replay');
    if (!checked.ok) return refuse(checked.reason, { field: checked.field });
    const fields = checked.fields;
    const missionId = fields.get('missionId');
    if (!isBoundedId(missionId, CAMPAIGN_LIMITS.idCodeUnits)) {
      return refuse(CAMPAIGN_REASONS.INVALID_MISSION_ID, { field: 'missionId' });
    }
    const meta = allMetaById.get(missionId);
    if (!meta) return refuse(CAMPAIGN_REASONS.MISSION_NOT_FOUND, { field: 'missionId' });
    const tickCheck = recordTickOption(fields);
    if (!tickCheck.ok) return refuse(tickCheck.reason, { field: tickCheck.field });
    const ns = metaNamespace(meta);
    if (meta.stage !== null) {
      const unlocked = isStageUnlocked(meta);
      if (!unlocked.ok) {
        return refuse(CAMPAIGN_REASONS.STAGE_LOCKED, {
          missionId,
          stage: meta.stage,
          missingPrerequisite: unlocked.missingPrerequisite,
        });
      }
    }
    const info = latestAttemptInfo(missionId);
    if (!info.record || !info.instance || !info.state) {
      return refuse(CAMPAIGN_REASONS.INSTANCE_NOT_FOUND, { missionId, namespace: ns });
    }
    if (info.state.status === 'ACTIVE' || info.instance.state === MISSION_STATES.ACTIVE) {
      return refuse(CAMPAIGN_REASONS.INSTANCE_ALREADY_ACTIVE, {
        missionId,
        namespace: ns,
        instanceId: info.instance.instanceId,
        attempt: info.instance.attempt,
      });
    }
    if (info.state.status === 'AWAITING_GATE') {
      return refuse(CAMPAIGN_REASONS.STAGE_AWAITING_GATE, {
        missionId,
        namespace: ns,
        instanceId: info.instance.instanceId,
        attempt: info.instance.attempt,
      });
    }
    const replayed = tracker.replay({ missionId, namespace: ns });
    if (!replayed.ok) return deepFreeze({ ...replayed, missionId, namespace: ns });
    const record = info.record;
    const state = createAttemptState(record, replayed.instance);
    record.attempts.set(state.attempt, state);
    attemptIndex.set(state.instanceId, { record, state });
    counters.attemptsReplayed += 1;
    return deepFreeze({
      ...replayed,
      namespace: ns,
      stage: meta.stage,
      missionId,
      replayPolicy: replayed.replayPolicy ?? meta.definition.replay,
      gate: {
        kind: meta.gate.kind,
        schema: meta.gate.schema ?? null,
        inspectionTarget: meta.gate.inspectionTarget ?? null,
      },
    });
  }

  function advance(tick) {
    if (!isNonNegativeSafeInteger(tick)) return refuse(CAMPAIGN_REASONS.INVALID_TICK, { field: 'tick' });
    if (tick < clock) return refuse(CAMPAIGN_REASONS.STALE_TICK, { field: 'tick' });
    const previous = clock;
    clock = tick;
    const advanced = tracker.advance(tick);
    if (!advanced.ok) {
      clock = previous;
      return refuse(advanced.reason ?? CAMPAIGN_REASONS.INVALID_TICK, { field: advanced.field });
    }
    const failures = [];
    const settlements = [];
    for (const instanceId of advanced.expired ?? []) {
      const entry = attemptIndex.get(instanceId);
      if (!entry) continue;
      const instance = instanceForRecord(entry.record, entry.state);
      const closedTick = instance && instance.closedTick !== null ? instance.closedTick : tick;
      if (markFailed(entry.record, entry.state, CAMPAIGN_REASONS.EVALUATION_WINDOW_EXPIRED, closedTick)) {
        failures.push({
          namespace: entry.record.namespace,
          missionId: entry.record.missionId,
          instanceId: entry.state.instanceId,
          attempt: entry.state.attempt,
          failureReason: entry.state.failureReason,
          closedTick: entry.state.closedTick,
        });
      }
    }
    const pendingGate = [];
    for (const record of records.values()) {
      for (const state of record.attempts.values()) {
        if (state.status !== 'AWAITING_GATE') continue;
        if (clock <= state.deadlineTick) continue;
        pendingGate.push({ record, state });
      }
    }
    for (const { record, state } of pendingGate) {
      const closedTick = state.deadlineTick + 1;
      if (markFailed(record, state, CAMPAIGN_REASONS.GATE_DEADLINE_EXPIRED, closedTick)) {
        counters.gateDeadlineFailures += 1;
        failures.push({
          namespace: record.namespace,
          missionId: record.missionId,
          instanceId: state.instanceId,
          attempt: state.attempt,
          failureReason: state.failureReason,
          closedTick: state.closedTick,
        });
      }
    }
    if (tick !== previous) counters.ticksAdvanced += 1;
    return deepFreeze({
      ok: true,
      status: 'ADVANCED',
      reason: null,
      tick: clock,
      expired: advanced.expired ?? [],
      failures,
      settlements,
    });
  }

  function ingestEvent(raw) {
    const trackerResult = tracker.ingestEvent(raw);
    if (!trackerResult.ok || trackerResult.accepted !== true) return trackerResult;
    counters.eventsIngested += 1;
    counters.eventsAccepted += 1;
    const validation = validateMissionEvent(raw);
    const event = validation.ok ? validation.event : null;
    const processed = processTrackerResult(trackerResult, event);
    return deepFreeze({
      ...trackerResult,
      settlements: processed.settlements,
      failures: processed.failures,
    });
  }

  function observeTaxiSelection(raw) {
    const checked = validateInputRecord(raw, ['vehicleId', 'driverKind', 'tick'], ['vehicleId', 'driverKind', 'tick'], 'taxiSelection');
    if (!checked.ok) return refuse(checked.reason, { field: checked.field });
    const fields = checked.fields;
    const vehicleId = fields.get('vehicleId');
    const driverKind = fields.get('driverKind');
    const tick = fields.get('tick');
    if (!isBoundedId(vehicleId, CAMPAIGN_LIMITS.idCodeUnits)) {
      return refuse(CAMPAIGN_REASONS.INVALID_ID, { field: 'vehicleId' });
    }
    if (typeof driverKind !== 'string' || !isBoundedId(driverKind, 64)) {
      return refuse(CAMPAIGN_REASONS.INVALID_FIELD, { field: 'driverKind' });
    }
    if (!isNonNegativeSafeInteger(tick)) {
      return refuse(CAMPAIGN_REASONS.INVALID_TICK, { field: 'tick' });
    }
    if (driverKind !== 'TAXI') {
      return refuse(CAMPAIGN_REASONS.NOT_A_TAXI, { driverKind });
    }
    const tickCheck = checkFactTick(tick);
    if (!tickCheck.ok) return refuse(tickCheck.reason, { field: tickCheck.field });
    const live = listLiveAttempts();
    if (live.length === 0) return refuse(CAMPAIGN_REASONS.NO_ACTIVE_ATTEMPT);
    const appliedTo = [];
    for (const { state, instance } of live) {
      if (tick < instance.startedTick || tick > instance.deadlineTick) continue;
      const key = `${vehicleId}\u0000${tick}`;
      const exists = state.gate.selections.some((entry) => `${entry.vehicleId}\u0000${entry.tick}` === key);
      if (!exists) {
        appendBounded(state.gate.selections, { vehicleId, tick }, CAMPAIGN_EVIDENCE_LIMITS.selections);
      }
      appliedTo.push(instance.instanceId);
    }
    if (appliedTo.length === 0) return refuse(CAMPAIGN_REASONS.OUTSIDE_WINDOW, { tick });
    lastFactTick = Math.max(lastFactTick, tick);
    counters.selectionsObserved += 1;
    const refreshed = refreshInstances(appliedTo);
    return deepFreeze({
      ok: true,
      status: 'ACCEPTED',
      reason: null,
      accepted: true,
      recorded: true,
      kind: driverKind,
      vehicleId,
      tick,
      appliedTo,
      settlements: refreshed.settlements,
      failures: refreshed.failures,
    });
  }

  function observeInspection(raw) {
    const checked = validateInputRecord(
      raw,
      ['target', 'profileVersionId', 'tick'],
      ['target', 'profileVersionId', 'tick'],
      'inspection',
    );
    if (!checked.ok) return refuse(checked.reason, { field: checked.field });
    const fields = checked.fields;
    const target = fields.get('target');
    const profileVersionId = fields.get('profileVersionId');
    const tick = fields.get('tick');
    if (typeof target !== 'string' || !Object.values(CAMPAIGN_INSPECTION_TARGETS).includes(target)) {
      return refuse(CAMPAIGN_REASONS.INVALID_TARGET, { field: 'target' });
    }
    if (!isBoundedId(profileVersionId, CAMPAIGN_LIMITS.idCodeUnits)) {
      return refuse(CAMPAIGN_REASONS.INVALID_ID, { field: 'profileVersionId' });
    }
    if (!isNonNegativeSafeInteger(tick)) {
      return refuse(CAMPAIGN_REASONS.INVALID_TICK, { field: 'tick' });
    }
    const tickCheck = checkFactTick(tick);
    if (!tickCheck.ok) return refuse(tickCheck.reason, { field: tickCheck.field });
    const live = listLiveAttempts();
    if (live.length === 0) return refuse(CAMPAIGN_REASONS.NO_ACTIVE_ATTEMPT);
    const appliedTo = [];
    for (const { state, instance } of live) {
      if (tick < instance.startedTick || tick > instance.deadlineTick) continue;
      const exists = state.gate.inspections.some((entry) => entry.target === target
        && entry.profileVersionId === profileVersionId && entry.tick === tick);
      if (!exists) {
        appendBounded(state.gate.inspections, { target, profileVersionId, tick }, CAMPAIGN_EVIDENCE_LIMITS.inspections);
      }
      appliedTo.push(instance.instanceId);
    }
    if (appliedTo.length === 0) return refuse(CAMPAIGN_REASONS.OUTSIDE_WINDOW, { tick });
    lastFactTick = Math.max(lastFactTick, tick);
    counters.inspectionsObserved += 1;
    const refreshed = refreshInstances(appliedTo);
    return deepFreeze({
      ok: true,
      status: 'ACCEPTED',
      reason: null,
      accepted: true,
      recorded: true,
      target,
      profileVersionId,
      tick,
      appliedTo,
      settlements: refreshed.settlements,
      failures: refreshed.failures,
    });
  }

  function validateFleetBinding(meta, instance, result) {
    if (result.missionId !== meta.missionId) return CAMPAIGN_REASONS.MISSION_BINDING_MISMATCH;
    if (result.definitionVersion !== meta.definition.definitionVersion) return CAMPAIGN_REASONS.DEFINITION_VERSION_MISMATCH;
    if (!result.briefing || typeof result.briefing !== 'object') return CAMPAIGN_REASONS.INVALID_EVALUATION_RESULT;
    if (result.briefing.missionId !== meta.missionId
      || result.briefing.definitionVersion !== meta.definition.definitionVersion) {
      return CAMPAIGN_REASONS.DEFINITION_VERSION_MISMATCH;
    }
    if (result.briefing.incidentBudget !== meta.definition.incidentBudget
      || result.briefing.windowTicks !== meta.definition.windowTicks) {
      return CAMPAIGN_REASONS.EVALUATOR_MISMATCH;
    }
    if (result.attempt !== instance.attempt) return CAMPAIGN_REASONS.ATTEMPT_MISMATCH;
    return null;
  }

  function submitEvaluation(raw) {
    const checked = validateInputRecord(raw, ['missionId', 'result', 'tick'], ['missionId', 'result'], 'evaluation');
    if (!checked.ok) return refuse(checked.reason, { field: checked.field });
    const fields = checked.fields;
    const missionId = fields.get('missionId');
    const result = fields.get('result');
    if (!isBoundedId(missionId, CAMPAIGN_LIMITS.idCodeUnits)) {
      return refuse(CAMPAIGN_REASONS.INVALID_MISSION_ID, { field: 'missionId' });
    }
    const meta = allMetaById.get(missionId);
    if (!meta) return refuse(CAMPAIGN_REASONS.MISSION_NOT_FOUND, { field: 'missionId' });
    if (meta.gate.kind !== CAMPAIGN_GATE_KINDS.EVALUATOR) {
      return refuse(CAMPAIGN_REASONS.EVALUATOR_NOT_REQUIRED, { missionId });
    }
    let tick = clock;
    if (fields.has('tick')) {
      tick = fields.get('tick');
      if (!isNonNegativeSafeInteger(tick)) return refuse(CAMPAIGN_REASONS.INVALID_TICK, { field: 'tick' });
    }
    if (tick > clock) return refuse(CAMPAIGN_REASONS.FUTURE_TICK, { field: 'tick' });
    if (tick < lastFactTick) return refuse(CAMPAIGN_REASONS.STALE_TICK, { field: 'tick' });
    const info = latestAttemptInfo(missionId);
    if (!info.record || !info.instance || !info.state) {
      return refuse(CAMPAIGN_REASONS.INSTANCE_NOT_FOUND, { missionId, namespace: metaNamespace(meta) });
    }
    if (info.state.status !== 'ACTIVE' && info.state.status !== 'AWAITING_GATE') {
      return refuse(CAMPAIGN_REASONS.INSTANCE_NOT_ACTIVE, {
        missionId,
        namespace: metaNamespace(meta),
        attempt: info.state.attempt,
        state: info.state.status,
      });
    }
    if (tick < info.instance.startedTick || tick > info.instance.deadlineTick) {
      return refuse(CAMPAIGN_REASONS.OUTSIDE_WINDOW, { tick, startedTick: info.instance.startedTick, deadlineTick: info.instance.deadlineTick });
    }
    const expectedSchema = meta.gate.schema;
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      counters.evaluationsRejected += 1;
      return refuse(CAMPAIGN_REASONS.INVALID_EVALUATION_RESULT, { field: 'result' });
    }
    if (result.schema !== expectedSchema) {
      counters.evaluationsRejected += 1;
      return refuse(CAMPAIGN_REASONS.EVALUATOR_SCHEMA_MISMATCH, {
        field: 'result.schema',
        expectedSchema,
        receivedSchema: typeof result.schema === 'string' ? result.schema : null,
      });
    }
    if (result.ok !== true) {
      counters.evaluationsRejected += 1;
      return refuse(CAMPAIGN_REASONS.INVALID_EVALUATION_RESULT, {
        field: 'result.ok',
        evaluatorReason: typeof result.reason === 'string' ? result.reason : null,
      });
    }
    if (result.readOnly !== true
      || result.profileWrites !== 0
      || result.learningJobs !== 0
      || result.xpWrites !== 0) {
      counters.evaluationsRejected += 1;
      return refuse(CAMPAIGN_REASONS.INVALID_EVALUATION_RESULT, { field: 'result.readOnly' });
    }
    const gateHelper = EVALUATOR_GATES[expectedSchema];
    if (typeof gateHelper !== 'function') {
      return refuse(CAMPAIGN_REASONS.EVALUATOR_SCHEMA_MISMATCH, { expectedSchema });
    }
    const gateResult = gateHelper(result);
    if (gateResult.completed !== true || gateResult.gate !== 'PROGRESS') {
      const summary = {
        schema: expectedSchema,
        gate: 'NO_PROGRESS',
        state: typeof result.state === 'string' ? result.state : (typeof result.status === 'string' ? result.status : null),
        reason: typeof gateResult.reason === 'string' ? gateResult.reason : CAMPAIGN_REASONS.GATE_UNSATISFIED,
        recordedTick: tick,
        fingerprint: null,
        versionId: null,
        profileVersionId: null,
        missionId: null,
        definitionVersion: null,
        attemptBinding: null,
        incidentBudget: null,
        windowTicks: null,
        segmentClosedTick: null,
        publishedTick: null,
        appliedTick: null,
        changeCount: null,
      };
      let fingerprint = null;
      try {
        fingerprint = fnv1a64Hex(canonicalStringify(result));
      } catch {
        fingerprint = null;
      }
      summary.fingerprint = fingerprint;
      info.state.gate.lastEvaluation = deepFreeze(summary);
      lastFactTick = Math.max(lastFactTick, tick);
      counters.evaluationsRecorded += 1;
      return deepFreeze({
        ok: true,
        status: 'ACCEPTED',
        reason: null,
        accepted: true,
        recorded: true,
        missionId,
        instanceId: info.instance.instanceId,
        attempt: info.state.attempt,
        schema: expectedSchema,
        gate: 'NO_PROGRESS',
        gateReason: summary.reason,
        completedGate: false,
        settled: false,
        settlement: null,
        record: summary,
      });
    }

    if (expectedSchema === CITY_OBJECTIVE_SCHEMA) {
      if (result.missionId !== meta.missionId) {
        counters.evaluationsRejected += 1;
        return refuse(CAMPAIGN_REASONS.MISSION_BINDING_MISMATCH, { field: 'result.missionId' });
      }
      if (!isBoundedId(result.profileVersionId, CAMPAIGN_LIMITS.idCodeUnits)) {
        counters.evaluationsRejected += 1;
        return refuse(CAMPAIGN_REASONS.INVALID_EVALUATION_RESULT, { field: 'result.profileVersionId' });
      }
    } else if (expectedSchema === HABIT_OBJECTIVE_SCHEMA) {
      if (result.missionId !== meta.missionId) {
        counters.evaluationsRejected += 1;
        return refuse(CAMPAIGN_REASONS.MISSION_BINDING_MISMATCH, { field: 'result.missionId' });
      }
    } else if (expectedSchema === FLEET_OBJECTIVE_SCHEMA) {
      const fleetProblem = validateFleetBinding(meta, info.instance, result);
      if (fleetProblem !== null) {
        counters.evaluationsRejected += 1;
        return refuse(fleetProblem, { field: 'result' });
      }
    } else if (expectedSchema === LEARNING_DEMONSTRATION_SCHEMA) {
      if (!isBoundedId(result.versionId, 256) || result.versionId === result.baseVersionId) {
        counters.evaluationsRejected += 1;
        return refuse(CAMPAIGN_REASONS.INVALID_EVALUATION_RESULT, { field: 'result.versionId' });
      }
      if (!isNonNegativeSafeInteger(result.segmentClosedTick)
        || !isNonNegativeSafeInteger(result.publishedTick)
        || !isNonNegativeSafeInteger(result.appliedTick)
        || result.publishedTick < result.segmentClosedTick
        || result.appliedTick < result.publishedTick) {
        counters.evaluationsRejected += 1;
        return refuse(CAMPAIGN_REASONS.OUT_OF_ORDER, { field: 'result.appliedTick' });
      }
      if (result.segmentClosedTick < info.instance.startedTick
        || result.appliedTick > info.instance.deadlineTick
        || result.appliedTick > tick) {
        counters.evaluationsRejected += 1;
        return refuse(CAMPAIGN_REASONS.OUTSIDE_WINDOW, { field: 'result.appliedTick' });
      }
    }
    let fingerprint;
    try {
      fingerprint = fnv1a64Hex(canonicalStringify(result));
    } catch {
      counters.evaluationsRejected += 1;
      return refuse(CAMPAIGN_REASONS.INVALID_EVALUATION_RESULT, { field: 'result' });
    }
    const summary = {
      schema: expectedSchema,
      gate: 'PROGRESS',
      state: typeof result.state === 'string' ? result.state : (typeof result.verdict === 'string' ? result.verdict : 'PROGRESS'),
      reason: null,
      recordedTick: tick,
      fingerprint,
      versionId: expectedSchema === LEARNING_DEMONSTRATION_SCHEMA ? result.versionId : null,
      profileVersionId: expectedSchema === CITY_OBJECTIVE_SCHEMA ? result.profileVersionId : null,
      missionId: (expectedSchema === CITY_OBJECTIVE_SCHEMA || expectedSchema === HABIT_OBJECTIVE_SCHEMA || expectedSchema === FLEET_OBJECTIVE_SCHEMA)
        ? result.missionId
        : null,
      definitionVersion: expectedSchema === FLEET_OBJECTIVE_SCHEMA ? result.definitionVersion : null,
      attemptBinding: expectedSchema === FLEET_OBJECTIVE_SCHEMA ? result.attempt : null,
      incidentBudget: expectedSchema === FLEET_OBJECTIVE_SCHEMA ? result.briefing.incidentBudget : null,
      windowTicks: expectedSchema === FLEET_OBJECTIVE_SCHEMA ? result.briefing.windowTicks : null,
      segmentClosedTick: expectedSchema === LEARNING_DEMONSTRATION_SCHEMA ? result.segmentClosedTick : null,
      publishedTick: expectedSchema === LEARNING_DEMONSTRATION_SCHEMA ? result.publishedTick : null,
      appliedTick: expectedSchema === LEARNING_DEMONSTRATION_SCHEMA ? result.appliedTick : null,
      changeCount: expectedSchema === LEARNING_DEMONSTRATION_SCHEMA ? result.changeCount : null,
    };
    const frozenSummary = deepFreeze(summary);
    info.state.gate.evaluation = frozenSummary;
    info.state.gate.lastEvaluation = frozenSummary;
    lastFactTick = Math.max(lastFactTick, tick);
    counters.evaluationsRecorded += 1;
    const outcome = trySettleAttempt(info.record, info.state);
    const settlements = [];
    if (outcome.settled) {
      settlements.push({
        namespace: info.record.namespace,
        missionId: info.record.missionId,
        instanceId: info.state.instanceId,
        attempt: info.state.attempt,
        settlement: outcome.settlement,
      });
    }
    return deepFreeze({
      ok: true,
      status: 'ACCEPTED',
      reason: null,
      accepted: true,
      recorded: true,
      missionId,
      instanceId: info.instance.instanceId,
      attempt: info.state.attempt,
      schema: expectedSchema,
      gate: 'PROGRESS',
      gateReason: null,
      completedGate: true,
      settled: outcome.settled === true,
      settlement: outcome.settled ? outcome.settlement : null,
      settlements,
      record: summary,
    });
  }

  function abandon(raw) {
    const checked = validateInputRecord(raw, ['missionId', 'tick'], ['missionId'], 'abandon');
    if (!checked.ok) return refuse(checked.reason, { field: checked.field });
    const fields = checked.fields;
    const missionId = fields.get('missionId');
    if (!isBoundedId(missionId, CAMPAIGN_LIMITS.idCodeUnits)) {
      return refuse(CAMPAIGN_REASONS.INVALID_MISSION_ID, { field: 'missionId' });
    }
    const meta = allMetaById.get(missionId);
    if (!meta) return refuse(CAMPAIGN_REASONS.MISSION_NOT_FOUND, { field: 'missionId' });
    const tickCheck = recordTickOption(fields);
    if (!tickCheck.ok) return refuse(tickCheck.reason, { field: tickCheck.field });
    const ns = metaNamespace(meta);
    const info = latestAttemptInfo(missionId);
    if (!info.record || !info.instance || !info.state) {
      return refuse(CAMPAIGN_REASONS.INSTANCE_NOT_FOUND, { missionId, namespace: ns });
    }
    if (info.state.status === 'ACTIVE') {
      const abandoned = tracker.abandon({ missionId, namespace: ns });
      if (!abandoned.ok) return deepFreeze({ ...abandoned, missionId, namespace: ns });
      markFailed(info.record, info.state, CAMPAIGN_REASONS.PLAYER_ABANDONED, info.instance.closedTick ?? clock);
    } else if (info.state.status === 'AWAITING_GATE') {
      markFailed(info.record, info.state, CAMPAIGN_REASONS.PLAYER_ABANDONED, clock);
    } else {
      return refuse(CAMPAIGN_REASONS.INSTANCE_NOT_ACTIVE, {
        missionId,
        namespace: ns,
        instanceId: info.state.instanceId,
        attempt: info.state.attempt,
        state: info.state.status,
      });
    }
    counters.abandons += 1;
    return deepFreeze({
      ok: true,
      status: 'ABANDONED',
      reason: null,
      missionId,
      namespace: ns,
      instanceId: info.state.instanceId,
      attempt: info.state.attempt,
      failureReason: info.state.failureReason,
      closedTick: info.state.closedTick,
    });
  }

  function reset(raw) {
    const checked = validateInputRecord(raw, ['tick'], [], 'reset');
    if (!checked.ok) return refuse(checked.reason, { field: checked.field });
    if (checked.fields.has('tick')) {
      const tick = checked.fields.get('tick');
      if (!isNonNegativeSafeInteger(tick)) return refuse(CAMPAIGN_REASONS.INVALID_TICK, { field: 'tick' });
      if (tick < clock) return refuse(CAMPAIGN_REASONS.STALE_TICK, { field: 'tick' });
      if (tick > clock) {
        const advanced = advance(tick);
        if (!advanced.ok) return advanced;
      }
    }
    const closedInstances = [];
    const trackerReset = tracker.reset({});
    if (!trackerReset.ok) return refuse(trackerReset.reason ?? CAMPAIGN_REASONS.REWARD_SETTLEMENT_FAILED, { field: trackerReset.field });
    for (const instanceId of trackerReset.closedInstances ?? []) {
      const entry = attemptIndex.get(instanceId);
      if (!entry) continue;
      if (markFailed(entry.record, entry.state, CAMPAIGN_REASONS.SCENARIO_RESET, clock)) {
        closedInstances.push({
          namespace: entry.record.namespace,
          missionId: entry.record.missionId,
          instanceId: entry.state.instanceId,
          attempt: entry.state.attempt,
          reason: CAMPAIGN_REASONS.SCENARIO_RESET,
        });
      }
    }
    const pendingGate = [];
    for (const record of records.values()) {
      for (const state of record.attempts.values()) {
        if (state.status === 'AWAITING_GATE') pendingGate.push({ record, state });
      }
    }
    for (const { record, state } of pendingGate) {
      if (markFailed(record, state, CAMPAIGN_REASONS.SCENARIO_RESET, clock)) {
        closedInstances.push({
          namespace: record.namespace,
          missionId: record.missionId,
          instanceId: state.instanceId,
          attempt: state.attempt,
          reason: CAMPAIGN_REASONS.SCENARIO_RESET,
        });
      }
    }
    counters.resets += 1;
    const completedStages = catalog.stages.filter((stage) => records.get(recordKey(namespace, stage.missionId))?.completed === true).length;
    appendJournal({
      op: 'RESET',
      namespace,
      tick: clock,
      closedInstances: closedInstances.map((entry) => ({ ...entry })),
    });
    return deepFreeze({
      ok: true,
      status: 'RESET',
      reason: null,
      tick: clock,
      closedInstances,
      rewardsPreserved: rewards.rewards().length,
      completedStagesPreserved: completedStages,
    });
  }

  function gateReadModel(meta, state, instance) {
    const gateSpec = meta.gate;
    const checked = state && instance
      ? checkGate(meta, state, instance)
      : {
        kind: gateSpec.kind,
        schema: gateSpec.schema ?? null,
        inspectionTarget: gateSpec.inspectionTarget ?? null,
        satisfied: false,
        inspectionSatisfied: gateSpec.inspectionTarget === null,
        reason: CAMPAIGN_REASONS.GATE_UNSATISFIED,
      };
    return {
      kind: checked.kind,
      schema: checked.schema,
      inspectionTarget: checked.inspectionTarget,
      satisfied: checked.satisfied === true,
      inspectionSatisfied: checked.inspectionSatisfied === true,
      reason: checked.reason,
      evaluationGate: state?.gate.evaluation?.gate ?? null,
      evaluationRecordedTick: state?.gate.evaluation?.recordedTick ?? null,
      lastEvaluationGate: state?.gate.lastEvaluation?.gate ?? null,
      lastEvaluationReason: state?.gate.lastEvaluation?.reason ?? null,
      evidenceCounts: {
        selections: state?.gate.selections.length ?? 0,
        dropoffs: state?.gate.dropoffs.length ?? 0,
        activations: state?.gate.activations.length ?? 0,
        inspections: state?.gate.inspections.length ?? 0,
      },
    };
  }

  function stageRow(meta, allRewardRows) {
    const ns = metaNamespace(meta);
    const record = records.get(recordKey(ns, meta.missionId)) ?? null;
    const lookup = tracker.getInstance({ missionId: meta.missionId, namespace: ns });
    const instance = lookup.ok ? lookup.instance : null;
    const state = instance && record ? (record.attempts.get(instance.attempt) ?? null) : null;
    const completed = record ? record.completed === true : false;
    let unlocked = true;
    let missingPrerequisites = [];
    if (meta.stage !== null && meta.stage > 1) {
      const previousId = CAMPAIGN_MISSION_IDS[meta.stage - 2];
      const prevUnlocked = isStageUnlocked(meta);
      unlocked = prevUnlocked.ok;
      if (!unlocked) missingPrerequisites = [prevUnlocked.missingPrerequisite ?? previousId];
    }
    let stateName;
    if (!unlocked) stateName = 'LOCKED';
    else if (state && state.status === 'ACTIVE') stateName = 'ACTIVE';
    else if (state && state.status === 'AWAITING_GATE') stateName = 'AWAITING_GATE';
    else if (completed) stateName = 'COMPLETED';
    else if (state && state.status === 'FAILED') stateName = 'FAILED';
    else stateName = 'AVAILABLE';
    const rewardIdentities = allRewardRows
      .filter((row) => row.namespace === ns && row.missionId === meta.missionId)
      .map((row) => row.rewardIdentity);
    const attempts = record ? record.attempts.size : 0;
    return deepFreeze({
      stage: meta.stage,
      comfort: meta.stage === null,
      missionId: meta.missionId,
      namespace: ns,
      titleKey: meta.titleKey,
      descriptionKey: meta.descriptionKey,
      definitionVersion: meta.definition.definitionVersion,
      state: stateName,
      unlocked,
      completed,
      completedTick: record ? record.completedTick : null,
      prerequisites: [...meta.definition.prerequisites],
      missingPrerequisites,
      windowTicks: meta.definition.windowTicks,
      incidentBudget: meta.definition.incidentBudget,
      replay: meta.definition.replay,
      replayPolicy: meta.definition.replay,
      objectives: meta.definition.objectives,
      rewards: meta.definition.rewards,
      attempt: instance ? instance.attempt : 0,
      attempts,
      nextAttempt: attempts < CAMPAIGN_MAX_ATTEMPTS_PER_MISSION ? attempts + 1 : null,
      maxAttempts: CAMPAIGN_MAX_ATTEMPTS_PER_MISSION,
      instanceId: instance ? instance.instanceId : null,
      trackerState: instance ? instance.state : null,
      lastAttemptStatus: state ? state.status : null,
      lastAttemptReplay: attempts > 1,
      startedTick: instance ? instance.startedTick : null,
      deadlineTick: instance ? instance.deadlineTick : null,
      closedTick: state ? state.closedTick : (instance ? instance.closedTick : null),
      failureReason: state ? state.failureReason : null,
      settlement: state ? state.settlement : null,
      settlementError: state ? state.settlementError : null,
      gate: gateReadModel(meta, state, instance),
      rewardsGranted: rewardIdentities,
    });
  }

  function readModel() {
    const allRewardRows = rewards.rewards();
    const stages = catalog.stages.map((meta) => stageRow(meta, allRewardRows));
    const comfortRow = stageRow(comfortMeta, allRewardRows);
    const completedStages = stages.filter((row) => row.completed).length;
    const currentStage = stages.find((row) => !row.completed) ?? null;
    return deepFreeze({
      schema: CAMPAIGN_READ_MODEL_SCHEMA,
      version: CAMPAIGN_VERSION,
      schemaVersion: CAMPAIGN_SCHEMA_VERSION,
      units: CAMPAIGN_UNITS,
      tickHz: CAMPAIGN_TICK_HZ,
      fixedDt: CAMPAIGN_FIXED_DT,
      tick: clock,
      namespace,
      comfortNamespace: CAMPAIGN_COMFORT_NAMESPACE,
      definitionVersion: catalog.definitionVersion,
      catalogDigest: tracker.catalogDigest,
      stageCount: CAMPAIGN_STAGE_COUNT,
      completedStages,
      currentStage: currentStage ? currentStage.missionId : null,
      campaignComplete: completedStages === CAMPAIGN_STAGE_COUNT,
      stages,
      comfort: comfortRow,
      journalOperations: journalOps.length,
      journalLimit: CAMPAIGN_JOURNAL_LIMIT,
      rewardsGranted: allRewardRows.length,
      capabilities: rewards.unlocks().capabilityIds,
      counters: cloneCampaignCounters(counters),
    });
  }

  function getStage(missionId) {
    const model = readModel();
    if (missionId === CAMPAIGN_COMFORT_MISSION_ID) return model.comfort;
    const row = model.stages.find((entry) => entry.missionId === missionId);
    return row ?? null;
  }

  function rewardProgress(input) {
    let ns = namespace;
    if (input !== undefined) {
      const checked = validateInputRecord(input, ['namespace'], [], 'rewardProgress');
      if (!checked.ok) return refuse(checked.reason, { field: checked.field });
      if (checked.fields.has('namespace')) {
        ns = checked.fields.get('namespace');
        if (!isBoundedId(ns, 128)) return refuse(CAMPAIGN_REASONS.INVALID_NAMESPACE, { field: 'namespace' });
      }
    }
    return rewards.progress({ namespace: ns });
  }

  function journal() {
    return deepFreeze({
      schema: CAMPAIGN_JOURNAL_SCHEMA,
      version: CAMPAIGN_VERSION,
      namespace,
      catalogDigest: tracker.catalogDigest,
      count: journalOps.length,
      limit: CAMPAIGN_JOURNAL_LIMIT,
      operations: journalOps.map((operation) => operation),
    });
  }

  function stats() {
    return deepFreeze({
      version: CAMPAIGN_VERSION,
      schemaVersion: CAMPAIGN_SCHEMA_VERSION,
      tickHz: CAMPAIGN_TICK_HZ,
      fixedDt: CAMPAIGN_FIXED_DT,
      namespace,
      comfortNamespace: CAMPAIGN_COMFORT_NAMESPACE,
      definitionVersion: catalog.definitionVersion,
      catalogDigest: tracker.catalogDigest,
      tick: clock,
      lastFactTick,
      completedStages: catalog.stages.filter((stage) => records.get(recordKey(namespace, stage.missionId))?.completed === true).length,
      missionRecords: records.size,
      attempts: [...records.values()].reduce((sum, record) => sum + record.attempts.size, 0),
      journalOperations: journalOps.length,
      counters: cloneCampaignCounters(counters),
      tracker: tracker.stats(),
      rewards: rewards.stats(),
    });
  }

  /* ---- Snapshot encoding/decoding --------------------------------------- */

  function encodeEvaluation(evaluation) {
    if (evaluation === null) return null;
    return {
      schema: evaluation.schema,
      gate: evaluation.gate,
      state: evaluation.state,
      reason: evaluation.reason,
      recordedTick: evaluation.recordedTick,
      fingerprint: evaluation.fingerprint,
      versionId: evaluation.versionId,
      profileVersionId: evaluation.profileVersionId,
      missionId: evaluation.missionId,
      definitionVersion: evaluation.definitionVersion,
      attemptBinding: evaluation.attemptBinding,
      incidentBudget: evaluation.incidentBudget,
      windowTicks: evaluation.windowTicks,
      segmentClosedTick: evaluation.segmentClosedTick,
      publishedTick: evaluation.publishedTick,
      appliedTick: evaluation.appliedTick,
      changeCount: evaluation.changeCount,
    };
  }

  function encodeSettlement(settlement) {
    if (settlement === null) return null;
    return {
      status: settlement.status,
      reason: settlement.reason,
      settledTick: settlement.settledTick,
      closedTick: settlement.closedTick,
      rewardIdentities: [...settlement.rewardIdentities],
      grantedRewardIdentities: [...settlement.grantedRewardIdentities],
      grantedRewardIds: [...settlement.grantedRewardIds],
      skippedRewardIds: [...settlement.skippedRewardIds],
      xpCredits: settlement.xpCredits.map((credit) => ({
        rewardIdentity: credit.rewardIdentity,
        ok: credit.ok,
        status: credit.status,
        reason: credit.reason,
        creditedMicroXp: credit.creditedMicroXp,
        entryId: credit.entryId,
      })),
    };
  }

  function encodeAttemptState(state) {
    return {
      attempt: state.attempt,
      instanceId: state.instanceId,
      startedTick: state.startedTick,
      deadlineTick: state.deadlineTick,
      status: state.status,
      failureReason: state.failureReason,
      closedTick: state.closedTick,
      failureRecorded: state.failureRecorded,
      rewardsFailureTick: state.rewardsFailureTick,
      settlementError: state.settlementError
        ? {
          reason: state.settlementError.reason,
          field: state.settlementError.field,
          tick: state.settlementError.tick,
        }
        : null,
      settlement: encodeSettlement(state.settlement),
      gate: {
        selections: state.gate.selections.map((entry) => ({ vehicleId: entry.vehicleId, tick: entry.tick })),
        dropoffs: state.gate.dropoffs.map((entry) => ({
          eventId: entry.eventId,
          vehicleId: entry.vehicleId,
          rideId: entry.rideId,
          tick: entry.tick,
        })),
        activations: state.gate.activations.map((entry) => ({ versionId: entry.versionId, tick: entry.tick })),
        inspections: state.gate.inspections.map((entry) => ({
          target: entry.target,
          profileVersionId: entry.profileVersionId,
          tick: entry.tick,
        })),
        evaluation: encodeEvaluation(state.gate.evaluation),
        lastEvaluation: encodeEvaluation(state.gate.lastEvaluation),
      },
    };
  }

  function snapshot() {
    const missions = [...records.values()]
      .sort((a, b) => compareIds(a.namespace, b.namespace) || compareIds(a.missionId, b.missionId))
      .map((record) => ({
        namespace: record.namespace,
        missionId: record.missionId,
        stage: record.stageIndex,
        completed: record.completed,
        completedTick: record.completedTick,
        attempts: [...record.attempts.values()]
          .sort((a, b) => a.attempt - b.attempt)
          .map(encodeAttemptState),
      }));
    return deepFreeze({
      version: CAMPAIGN_SNAPSHOT_VERSION,
      schemaVersion: CAMPAIGN_SCHEMA_VERSION,
      kind: 'campaign-snapshot',
      units: CAMPAIGN_UNITS,
      tickHz: CAMPAIGN_TICK_HZ,
      fixedDt: CAMPAIGN_FIXED_DT,
      catalogDigest: tracker.catalogDigest,
      namespace,
      definitionVersion: catalog.definitionVersion,
      tick: clock,
      lastFactTick,
      tracker: tracker.snapshot(),
      rewards: rewards.snapshot(),
      missions,
      journal: journalOps.map((operation) => operation),
      counters: cloneCampaignCounters(counters),
    });
  }

  function snapshotRefuse(reason, field, extras) {
    return deepFreeze({
      ok: false,
      restored: false,
      status: 'REFUSED',
      reason,
      field: field ?? null,
      ...(extras ?? {}),
    });
  }

  function validateEvaluationSnapshot(raw, meta, instanceWindow, path) {
    if (raw === null) return { ok: true, value: null };
    const inspected = inspectPlainRecord(raw);
    if (!inspected.ok) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: path };
    const keys = [
      'schema', 'gate', 'state', 'reason', 'recordedTick', 'fingerprint', 'versionId',
      'profileVersionId', 'missionId', 'definitionVersion', 'attemptBinding',
      'incidentBudget', 'windowTicks', 'segmentClosedTick', 'publishedTick',
      'appliedTick', 'changeCount',
    ];
    for (const name of inspected.names) {
      if (!keys.includes(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.${name}` };
    }
    for (const name of keys) {
      if (!inspected.fields.has(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.${name}` };
    }
    const f = inspected.fields;
    const schema = f.get('schema');
    if (schema !== meta.gate.schema) return { ok: false, reason: CAMPAIGN_REASONS.EVALUATOR_SCHEMA_MISMATCH, field: `${path}.schema` };
    const gate = f.get('gate');
    if (gate !== 'PROGRESS' && gate !== 'NO_PROGRESS') {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.gate` };
    }
    if (path.endsWith('.evaluation') && gate !== 'PROGRESS') {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.gate` };
    }
    const state = f.get('state');
    if (state !== null && !isBoundedId(state, 64)) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.state` };
    }
    const reason = f.get('reason');
    if (reason !== null && !isBoundedId(reason, 128)) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.reason` };
    }
    const recordedTick = f.get('recordedTick');
    if (!isNonNegativeSafeInteger(recordedTick)
      || recordedTick < instanceWindow.startedTick
      || recordedTick > instanceWindow.deadlineTick) {
      return { ok: false, reason: CAMPAIGN_REASONS.INVALID_TICK, field: `${path}.recordedTick` };
    }
    const fingerprint = f.get('fingerprint');
    if (fingerprint !== null && (typeof fingerprint !== 'string' || !HEX_16.test(fingerprint))) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.fingerprint` };
    }
    const optionalId = (name) => {
      const value = f.get(name);
      if (value !== null && !isBoundedId(value, 256)) {
        return { ok: false, field: `${path}.${name}` };
      }
      return { ok: true, value };
    };
    for (const name of ['versionId', 'profileVersionId', 'missionId']) {
      const check = optionalId(name);
      if (!check.ok) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: check.field };
    }
    for (const name of ['definitionVersion', 'attemptBinding', 'incidentBudget', 'windowTicks', 'segmentClosedTick', 'publishedTick', 'appliedTick', 'changeCount']) {
      const value = f.get(name);
      if (value !== null && !isNonNegativeSafeInteger(value)) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.${name}` };
      }
    }
    return {
      ok: true,
      value: {
        schema,
        gate,
        state,
        reason,
        recordedTick,
        fingerprint,
        versionId: f.get('versionId'),
        profileVersionId: f.get('profileVersionId'),
        missionId: f.get('missionId'),
        definitionVersion: f.get('definitionVersion'),
        attemptBinding: f.get('attemptBinding'),
        incidentBudget: f.get('incidentBudget'),
        windowTicks: f.get('windowTicks'),
        segmentClosedTick: f.get('segmentClosedTick'),
        publishedTick: f.get('publishedTick'),
        appliedTick: f.get('appliedTick'),
        changeCount: f.get('changeCount'),
      },
    };
  }

  function validateSettlementSnapshot(raw, attempt, path) {
    if (raw === null) return { ok: true, value: null };
    const inspected = inspectPlainRecord(raw);
    if (!inspected.ok) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: path };
    const keys = [
      'status', 'reason', 'settledTick', 'closedTick', 'rewardIdentities',
      'grantedRewardIdentities', 'grantedRewardIds', 'skippedRewardIds', 'xpCredits',
    ];
    for (const name of inspected.names) {
      if (!keys.includes(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.${name}` };
    }
    for (const name of keys) {
      if (!inspected.fields.has(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.${name}` };
    }
    const f = inspected.fields;
    const status = f.get('status');
    if (status !== 'SETTLED' && status !== 'NO_REWARD') {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.status` };
    }
    const reason = f.get('reason');
    if (reason !== null && !isBoundedId(reason, 256)) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.reason` };
    }
    const settledTick = f.get('settledTick');
    const closedTick = f.get('closedTick');
    if (!isNonNegativeSafeInteger(settledTick) || settledTick < closedTick
      || !isNonNegativeSafeInteger(closedTick) || closedTick !== attempt.closedTick) {
      return { ok: false, reason: CAMPAIGN_REASONS.INVALID_TICK, field: `${path}.settledTick` };
    }
    const parseIdList = (name, maxLength = 32) => {
      const value = f.get(name);
      if (!Array.isArray(value) || value.length > maxLength) return { ok: false, field: `${path}.${name}` };
      const seen = new Set();
      for (const id of value) {
        if (!isBoundedId(id, 256) || seen.has(id)) return { ok: false, field: `${path}.${name}` };
        seen.add(id);
      }
      return { ok: true, value: [...value], set: seen };
    };
    const rewardIdentities = parseIdList('rewardIdentities', 32);
    const grantedIds = parseIdList('grantedRewardIdentities', 32);
    const grantedRewardIds = parseIdList('grantedRewardIds', 32);
    const skippedIds = parseIdList('skippedRewardIds', 32);
    if (!rewardIdentities.ok) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: rewardIdentities.field };
    if (!grantedIds.ok) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: grantedIds.field };
    if (!grantedRewardIds.ok) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: grantedRewardIds.field };
    if (!skippedIds.ok) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: skippedIds.field };
    if (grantedIds.value.length !== grantedRewardIds.value.length) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.grantedRewardIdentities` };
    }
    for (const identity of grantedIds.value) {
      if (!rewardIdentities.set.has(identity)) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.grantedRewardIdentities` };
      }
    }
    const rawCredits = f.get('xpCredits');
    if (!Array.isArray(rawCredits) || rawCredits.length > 32) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.xpCredits` };
    }
    const xpCredits = [];
    for (let index = 0; index < rawCredits.length; index += 1) {
      const c = inspectPlainRecord(rawCredits[index]);
      if (!c.ok) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.xpCredits[${index}]` };
      const cKeys = ['rewardIdentity', 'ok', 'status', 'reason', 'creditedMicroXp', 'entryId'];
      for (const name of c.names) {
        if (!cKeys.includes(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.xpCredits[${index}].${name}` };
      }
      for (const name of cKeys) {
        if (!c.fields.has(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.xpCredits[${index}].${name}` };
      }
      const rewardIdentity = c.fields.get('rewardIdentity');
      if (!isBoundedId(rewardIdentity, 256) || !grantedIds.set.has(rewardIdentity)
        || typeof c.fields.get('ok') !== 'boolean'
        || typeof c.fields.get('status') !== 'string' || !isBoundedId(c.fields.get('status'), 64)
        || (c.fields.get('reason') !== null && !isBoundedId(c.fields.get('reason'), 128))
        || !isNonNegativeSafeInteger(c.fields.get('creditedMicroXp'))
        || (c.fields.get('entryId') !== null && !isBoundedId(c.fields.get('entryId'), 1024))) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.xpCredits[${index}]` };
      }
      xpCredits.push({
        rewardIdentity,
        ok: c.fields.get('ok'),
        status: c.fields.get('status'),
        reason: c.fields.get('reason'),
        creditedMicroXp: c.fields.get('creditedMicroXp'),
        entryId: c.fields.get('entryId'),
      });
    }
    return {
      ok: true,
      value: {
        status,
        reason,
        settledTick,
        closedTick,
        rewardIdentities: rewardIdentities.value,
        grantedRewardIdentities: grantedIds.value,
        grantedRewardIds: grantedRewardIds.value,
        skippedRewardIds: skippedIds.value,
        xpCredits,
      },
    };
  }

  function decodeAttemptSnapshot(raw, meta, ns, path) {
    const inspected = inspectPlainRecord(raw);
    if (!inspected.ok) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: path };
    const keys = [
      'attempt', 'instanceId', 'startedTick', 'deadlineTick', 'status', 'failureReason',
      'closedTick', 'failureRecorded', 'rewardsFailureTick', 'settlementError',
      'settlement', 'gate',
    ];
    for (const name of inspected.names) {
      if (!keys.includes(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.${name}` };
    }
    for (const name of keys) {
      if (!inspected.fields.has(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.${name}` };
    }
    const f = inspected.fields;
    const attempt = f.get('attempt');
    if (!isPositiveSafeInteger(attempt) || attempt > CAMPAIGN_MAX_ATTEMPTS_PER_MISSION) {
      return { ok: false, reason: CAMPAIGN_REASONS.INVALID_FIELD, field: `${path}.attempt` };
    }
    let expectedId;
    try {
      expectedId = missionInstanceId(ns, meta.missionId, attempt);
    } catch {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.attempt` };
    }
    if (f.get('instanceId') !== expectedId) {
      return { ok: false, reason: CAMPAIGN_REASONS.IDENTITY_MISMATCH, field: `${path}.instanceId` };
    }
    const startedTick = f.get('startedTick');
    const deadlineTick = f.get('deadlineTick');
    if (!isNonNegativeSafeInteger(startedTick) || !isNonNegativeSafeInteger(deadlineTick) || deadlineTick <= startedTick) {
      return { ok: false, reason: CAMPAIGN_REASONS.INVALID_TICK, field: `${path}.startedTick` };
    }
    if (deadlineTick - startedTick !== meta.definition.windowTicks) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.deadlineTick` };
    }
    const status = f.get('status');
    if (!['ACTIVE', 'AWAITING_GATE', 'COMPLETED', 'FAILED'].includes(status)) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.status` };
    }
    const failureReason = f.get('failureReason');
    const closedTick = f.get('closedTick');
    if (status === 'FAILED') {
      if (!failureReasonMatches(failureReason)) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.failureReason` };
      }
      if (!isNonNegativeSafeInteger(closedTick)) {
        return { ok: false, reason: CAMPAIGN_REASONS.INVALID_TICK, field: `${path}.closedTick` };
      }
    } else {
      if (failureReason !== null) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.failureReason` };
      if (status === 'ACTIVE' || status === 'AWAITING_GATE') {
        if (closedTick !== null) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.closedTick` };
      } else if (!isNonNegativeSafeInteger(closedTick)) {
        return { ok: false, reason: CAMPAIGN_REASONS.INVALID_TICK, field: `${path}.closedTick` };
      }
    }
    const failureRecorded = f.get('failureRecorded');
    const rewardsFailureTick = f.get('rewardsFailureTick');
    if (typeof failureRecorded !== 'boolean') {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.failureRecorded` };
    }
    if (status === 'FAILED') {
      if (failureRecorded !== true || !isNonNegativeSafeInteger(rewardsFailureTick) || rewardsFailureTick < closedTick) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.rewardsFailureTick` };
      }
    } else if (failureRecorded !== false || rewardsFailureTick !== null) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.failureRecorded` };
    }
    let settlementError = null;
    if (f.get('settlementError') !== null) {
      const se = inspectPlainRecord(f.get('settlementError'));
      if (!se.ok) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.settlementError` };
      for (const name of se.names) {
        if (!['reason', 'field', 'tick'].includes(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.settlementError.${name}` };
      }
      for (const name of ['reason', 'field', 'tick']) {
        if (!se.fields.has(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.settlementError.${name}` };
      }
      if (!isBoundedId(se.fields.get('reason'), 128)
        || (se.fields.get('field') !== null && !isBoundedId(se.fields.get('field'), 128))
        || !isNonNegativeSafeInteger(se.fields.get('tick'))) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.settlementError` };
      }
      settlementError = {
        reason: se.fields.get('reason'),
        field: se.fields.get('field'),
        tick: se.fields.get('tick'),
      };
    }
    const settlementCheck = validateSettlementSnapshot(f.get('settlement'), { closedTick: status === 'COMPLETED' ? closedTick : null }, `${path}.settlement`);
    if (!settlementCheck.ok) return settlementCheck;
    if (status === 'COMPLETED' && settlementCheck.value === null) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.settlement` };
    }
    if (status !== 'COMPLETED' && settlementCheck.value !== null) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.settlement` };
    }
    const gateInspected = inspectPlainRecord(f.get('gate'));
    if (!gateInspected.ok) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.gate` };
    const gateKeys = ['selections', 'dropoffs', 'activations', 'inspections', 'evaluation', 'lastEvaluation'];
    for (const name of gateInspected.names) {
      if (!gateKeys.includes(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.gate.${name}` };
    }
    for (const name of gateKeys) {
      if (!gateInspected.fields.has(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.gate.${name}` };
    }
    const rawGate = gateInspected.fields;
    const parseEvidenceArray = (name, limit, validator) => {
      const rawList = rawGate.get(name);
      if (!Array.isArray(rawList) || rawList.length > limit) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.gate.${name}` };
      }
      const out = [];
      for (let index = 0; index < rawList.length; index += 1) {
        const item = validator(rawList[index], `${path}.gate.${name}[${index}]`);
        if (!item.ok) return item;
        out.push(item.value);
      }
      return { ok: true, value: out };
    };
    const selections = parseEvidenceArray('selections', CAMPAIGN_EVIDENCE_LIMITS.selections, (rawItem, itemPath) => {
      const item = inspectPlainRecord(rawItem);
      if (!item.ok || item.names.length !== 2 || !item.fields.has('vehicleId') || !item.fields.has('tick')) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: itemPath };
      }
      const vehicleId = item.fields.get('vehicleId');
      const tick = item.fields.get('tick');
      if (!isBoundedId(vehicleId, CAMPAIGN_LIMITS.idCodeUnits) || !isNonNegativeSafeInteger(tick)
        || tick < startedTick || tick > deadlineTick) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: itemPath };
      }
      return { ok: true, value: { vehicleId, tick } };
    });
    if (!selections.ok) return selections;
    const dropoffs = parseEvidenceArray('dropoffs', CAMPAIGN_EVIDENCE_LIMITS.dropoffs, (rawItem, itemPath) => {
      const item = inspectPlainRecord(rawItem);
      if (!item.ok || item.names.length !== 4) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: itemPath };
      for (const name of ['eventId', 'vehicleId', 'rideId', 'tick']) {
        if (!item.fields.has(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${itemPath}.${name}` };
      }
      const eventId = item.fields.get('eventId');
      const vehicleId = item.fields.get('vehicleId');
      const rideId = item.fields.get('rideId');
      const tick = item.fields.get('tick');
      if (!isBoundedId(eventId, CAMPAIGN_LIMITS.idCodeUnits)
        || !isBoundedId(vehicleId, CAMPAIGN_LIMITS.idCodeUnits)
        || !isBoundedId(rideId, CAMPAIGN_LIMITS.idCodeUnits)
        || !isNonNegativeSafeInteger(tick) || tick < startedTick || tick > deadlineTick) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: itemPath };
      }
      return { ok: true, value: { eventId, vehicleId, rideId, tick } };
    });
    if (!dropoffs.ok) return dropoffs;
    const activations = parseEvidenceArray('activations', CAMPAIGN_EVIDENCE_LIMITS.activations, (rawItem, itemPath) => {
      const item = inspectPlainRecord(rawItem);
      if (!item.ok || item.names.length !== 2 || !item.fields.has('versionId') || !item.fields.has('tick')) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: itemPath };
      }
      const versionId = item.fields.get('versionId');
      const tick = item.fields.get('tick');
      if (!isBoundedId(versionId, CAMPAIGN_LIMITS.idCodeUnits) || !isNonNegativeSafeInteger(tick)
        || tick < startedTick || tick > deadlineTick) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: itemPath };
      }
      return { ok: true, value: { versionId, tick } };
    });
    if (!activations.ok) return activations;
    const inspections = parseEvidenceArray('inspections', CAMPAIGN_EVIDENCE_LIMITS.inspections, (rawItem, itemPath) => {
      const item = inspectPlainRecord(rawItem);
      if (!item.ok || item.names.length !== 3) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: itemPath };
      for (const name of ['target', 'profileVersionId', 'tick']) {
        if (!item.fields.has(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${itemPath}.${name}` };
      }
      const target = item.fields.get('target');
      const profileVersionId = item.fields.get('profileVersionId');
      const tick = item.fields.get('tick');
      if (!Object.values(CAMPAIGN_INSPECTION_TARGETS).includes(target)
        || !isBoundedId(profileVersionId, CAMPAIGN_LIMITS.idCodeUnits)
        || !isNonNegativeSafeInteger(tick) || tick < startedTick || tick > deadlineTick) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: itemPath };
      }
      return { ok: true, value: { target, profileVersionId, tick } };
    });
    if (!inspections.ok) return inspections;
    let evaluation;
    let lastEvaluation;
    if (meta.gate.kind === CAMPAIGN_GATE_KINDS.EVALUATOR) {
      const window = { startedTick, deadlineTick };
      const ev = validateEvaluationSnapshot(rawGate.get('evaluation'), meta, window, `${path}.gate.evaluation`);
      if (!ev.ok) return ev;
      const last = validateEvaluationSnapshot(rawGate.get('lastEvaluation'), meta, window, `${path}.gate.lastEvaluation`);
      if (!last.ok) return last;
      evaluation = ev.value;
      lastEvaluation = last.value;
    } else {
      if (rawGate.get('evaluation') !== null || rawGate.get('lastEvaluation') !== null) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.gate.evaluation` };
      }
      evaluation = null;
      lastEvaluation = null;
    }
    return {
      ok: true,
      value: {
        attempt,
        instanceId: expectedId,
        startedTick,
        deadlineTick,
        status,
        failureReason,
        closedTick,
        failureRecorded,
        rewardsFailureTick,
        settlementError,
        settlement: settlementCheck.value,
        gate: {
          selections: selections.value,
          dropoffs: dropoffs.value,
          activations: activations.value,
          inspections: inspections.value,
          evaluation,
          lastEvaluation,
        },
      },
    };
  }

  function validateCampaignSnapshot(rawSnapshot, minimumTick) {
    const inspected = inspectPlainRecord(rawSnapshot);
    if (!inspected.ok) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: inspected.field ?? 'snapshot' };
    const keys = [
      'version', 'schemaVersion', 'kind', 'units', 'tickHz', 'fixedDt', 'catalogDigest',
      'namespace', 'definitionVersion', 'tick', 'lastFactTick', 'tracker', 'rewards',
      'missions', 'journal', 'counters',
    ];
    for (const name of inspected.names) {
      if (!keys.includes(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: name };
    }
    for (const name of keys) {
      if (!inspected.fields.has(name) || inspected.fields.get(name) === undefined) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: name };
      }
    }
    const f = inspected.fields;
    if (f.get('version') !== CAMPAIGN_SNAPSHOT_VERSION
      || f.get('schemaVersion') !== CAMPAIGN_SCHEMA_VERSION
      || f.get('kind') !== 'campaign-snapshot'
      || f.get('units') !== CAMPAIGN_UNITS
      || f.get('tickHz') !== CAMPAIGN_TICK_HZ
      || f.get('fixedDt') !== CAMPAIGN_FIXED_DT) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: 'version' };
    }
    if (f.get('catalogDigest') !== tracker.catalogDigest) {
      return { ok: false, reason: CAMPAIGN_REASONS.CATALOG_MISMATCH, field: 'catalogDigest' };
    }
    if (f.get('namespace') !== namespace) {
      return { ok: false, reason: CAMPAIGN_REASONS.IDENTITY_MISMATCH, field: 'namespace' };
    }
    if (f.get('definitionVersion') !== catalog.definitionVersion) {
      return { ok: false, reason: CAMPAIGN_REASONS.DEFINITION_VERSION_MISMATCH, field: 'definitionVersion' };
    }
    const tick = f.get('tick');
    if (!isNonNegativeSafeInteger(tick)) return { ok: false, reason: CAMPAIGN_REASONS.INVALID_TICK, field: 'tick' };
    if (tick < minimumTick) return { ok: false, reason: CAMPAIGN_REASONS.STALE_SNAPSHOT, field: 'tick' };
    const lastFactTick = f.get('lastFactTick');
    if (!isNonNegativeSafeInteger(lastFactTick) || lastFactTick > tick) {
      return { ok: false, reason: CAMPAIGN_REASONS.INVALID_TICK, field: 'lastFactTick' };
    }
    const trackerCheck = validateMissionSnapshot(f.get('tracker'), {
      definitions: catalog.definitions,
      tick: minimumTick,
    });
    if (!trackerCheck.ok) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `tracker.${trackerCheck.field ?? 'snapshot'}`, nestedReason: trackerCheck.reason };
    }
    const trackerSnap = trackerCheck.snapshot;
    if (trackerSnap.tick !== tick) {
      return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: 'tracker.tick' };
    }
    const rewardsCheck = validateMissionRewardsSnapshot(f.get('rewards'), {
      definitions: catalog.definitions,
      namespace,
    });
    if (!rewardsCheck.ok) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `rewards.${rewardsCheck.field ?? 'snapshot'}`, nestedReason: rewardsCheck.reason };
    }
    const rewardsSnap = rewardsCheck.snapshot;
    if (rewardsSnap.catalogDigest !== tracker.catalogDigest) {
      return { ok: false, reason: CAMPAIGN_REASONS.CATALOG_MISMATCH, field: 'rewards.catalogDigest' };
    }
    if (rewardsSnap.tick > tick) {
      return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: 'rewards.tick' };
    }
    const rawMissions = f.get('missions');
    if (!Array.isArray(rawMissions) || rawMissions.length > catalog.definitions.length) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: 'missions' };
    }
    const decodedRecords = new Map();
    const decodedIndex = new Map();
    for (let index = 0; index < rawMissions.length; index += 1) {
      const path = `missions[${index}]`;
      const recInspected = inspectPlainRecord(rawMissions[index]);
      if (!recInspected.ok) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: path };
      const recKeys = ['namespace', 'missionId', 'stage', 'completed', 'completedTick', 'attempts'];
      for (const name of recInspected.names) {
        if (!recKeys.includes(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.${name}` };
      }
      for (const name of recKeys) {
        if (!recInspected.fields.has(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.${name}` };
      }
      const recF = recInspected.fields;
      const recNs = recF.get('namespace');
      const missionId = recF.get('missionId');
      const meta = allMetaById.get(missionId);
      if (!meta) return { ok: false, reason: CAMPAIGN_REASONS.MISSION_NOT_FOUND, field: `${path}.missionId` };
      if (recNs !== metaNamespace(meta)) {
        return { ok: false, reason: CAMPAIGN_REASONS.IDENTITY_MISMATCH, field: `${path}.namespace` };
      }
      if (recF.get('stage') !== (meta.stage ?? null)) {
        return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: `${path}.stage` };
      }
      const completedFlag = recF.get('completed');
      const completedTick = recF.get('completedTick');
      if (typeof completedFlag !== 'boolean') {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.completed` };
      }
      if (completedFlag) {
        if (!isNonNegativeSafeInteger(completedTick)) {
          return { ok: false, reason: CAMPAIGN_REASONS.INVALID_TICK, field: `${path}.completedTick` };
        }
      } else if (completedTick !== null) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.completedTick` };
      }
      const rawAttempts = recF.get('attempts');
      if (!Array.isArray(rawAttempts) || rawAttempts.length > CAMPAIGN_MAX_ATTEMPTS_PER_MISSION) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.attempts` };
      }
      const attempts = new Map();
      let previousAttempt = 0;
      for (let attemptIndexValue = 0; attemptIndexValue < rawAttempts.length; attemptIndexValue += 1) {
        const attemptPath = `${path}.attempts[${attemptIndexValue}]`;
        const decodedAttempt = decodeAttemptSnapshot(rawAttempts[attemptIndexValue], meta, recNs, attemptPath);
        if (!decodedAttempt.ok) return decodedAttempt;
        const value = decodedAttempt.value;
        if (value.attempt <= previousAttempt) {
          return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${attemptPath}.attempt` };
        }
        if (value.attempt !== previousAttempt + 1) {
          return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${attemptPath}.attempt` };
        }
        previousAttempt = value.attempt;
        attempts.set(value.attempt, value);
        decodedIndex.set(value.instanceId, {
          namespace: recNs,
          missionId,
          attempt: value.attempt,
        });
      }
      const key = recordKey(recNs, missionId);
      if (decodedRecords.has(key)) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.missionId` };
      }
      decodedRecords.set(key, {
        namespace: recNs,
        missionId,
        meta,
        stageIndex: meta.stage,
        attempts,
        completed: completedFlag,
        completedTick,
      });
    }

    // Cross-check tracker snapshot instances against campaign attempts.
    for (let index = 0; index < trackerSnap.instances.length; index += 1) {
      const inst = trackerSnap.instances[index];
      const path = `tracker.instances[${index}]`;
      const attemptInfo = decodedIndex.get(inst.instanceId);
      if (!attemptInfo) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.instanceId` };
      }
      if (attemptInfo.namespace !== inst.namespace || attemptInfo.missionId !== inst.missionId || attemptInfo.attempt !== inst.attempt) {
        return { ok: false, reason: CAMPAIGN_REASONS.IDENTITY_MISMATCH, field: `${path}.instanceId` };
      }
      const record = decodedRecords.get(recordKey(inst.namespace, inst.missionId));
      const attempt = record.attempts.get(inst.attempt);
      if (attempt.startedTick !== inst.startedTick || attempt.deadlineTick !== inst.deadlineTick) {
        return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: `${path}.startedTick` };
      }
      if (inst.state === MISSION_STATES.ACTIVE && attempt.status !== 'ACTIVE') {
        return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: `${path}.state` };
      }
      if (inst.state === MISSION_STATES.COMPLETED) {
        const allowed = attempt.status === 'AWAITING_GATE'
          || attempt.status === 'COMPLETED'
          || (attempt.status === 'FAILED'
            && (attempt.failureReason === CAMPAIGN_REASONS.GATE_DEADLINE_EXPIRED
              || attempt.failureReason === CAMPAIGN_REASONS.PLAYER_ABANDONED
              || attempt.failureReason === CAMPAIGN_REASONS.SCENARIO_RESET));
        if (!allowed) {
          return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: `${path}.state` };
        }
      }
      if (inst.state === MISSION_STATES.FAILED) {
        if (attempt.status !== 'FAILED' || attempt.failureReason !== inst.failureReason
          || attempt.closedTick !== inst.closedTick) {
          return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: `${path}.state` };
        }
      }
    }
    for (const record of decodedRecords.values()) {
      for (const attempt of record.attempts.values()) {
        const trackerInst = trackerSnap.instances.find((inst) => inst.instanceId === attempt.instanceId) ?? null;
        if (attempt.status === 'ACTIVE') {
          if (!trackerInst || trackerInst.state !== MISSION_STATES.ACTIVE) {
            return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: `missions.${record.missionId}.attempts.${attempt.attempt}` };
          }
        } else if (attempt.status === 'AWAITING_GATE') {
          if (!trackerInst || trackerInst.state !== MISSION_STATES.COMPLETED) {
            return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: `missions.${record.missionId}.attempts.${attempt.attempt}` };
          }
        }
      }
      const completedAttempts = [...record.attempts.values()].filter((attempt) => attempt.status === 'COMPLETED');
      const expectedCompleted = completedAttempts.length > 0;
      if (record.completed !== expectedCompleted) {
        return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: `missions.${record.missionId}.completed` };
      }
      if (expectedCompleted) {
        const minClosed = Math.min(...completedAttempts.map((attempt) => attempt.closedTick));
        if (record.completedTick !== minClosed) {
          return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: `missions.${record.missionId}.completedTick` };
        }
      }
    }
    for (let stageIndex = 1; stageIndex < catalog.stages.length; stageIndex += 1) {
      const meta = catalog.stages[stageIndex];
      const prevMeta = catalog.stages[stageIndex - 1];
      const record = decodedRecords.get(recordKey(namespace, meta.missionId));
      if (record && record.completed) {
        const prevRecord = decodedRecords.get(recordKey(namespace, prevMeta.missionId));
        if (!prevRecord || !prevRecord.completed) {
          return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: `missions.${meta.missionId}.completed` };
        }
      }
    }

    // Cross-check rewards snapshot failures/completions.
    const rewardsStateByKey = new Map();
    for (const state of rewardsSnap.missionStates) {
      rewardsStateByKey.set(recordKey(state.namespace, state.missionId), state);
    }
    const attemptByCompletionInstanceId = decodedIndex;
    for (const record of decodedRecords.values()) {
      const rewardState = rewardsStateByKey.get(recordKey(record.namespace, record.missionId));
      const failuresByAttempt = new Map((rewardState?.failures ?? []).map((failure) => [failure.attempt, failure]));
      const completionsByAttempt = new Map((rewardState?.completions ?? []).map((completion) => [completion.attempt, completion]));
      for (const attempt of record.attempts.values()) {
        if (attempt.status === 'FAILED') {
          const failure = failuresByAttempt.get(attempt.attempt);
          if (!failure || failure.tick !== attempt.rewardsFailureTick) {
            return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: `rewards.${record.missionId}.failures` };
          }
        } else if (attempt.status === 'COMPLETED') {
          const completion = completionsByAttempt.get(attempt.attempt);
          if (!completion
            || completion.completionKey !== attempt.instanceId
            || completion.instanceId !== attempt.instanceId
            || completion.closedTick !== attempt.closedTick
            || completion.definitionVersion !== record.meta.definition.definitionVersion) {
            return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: `rewards.${record.missionId}.completions` };
          }
          if (canonicalStringify(completion.grantedRewardIdentities) !== canonicalStringify(attempt.settlement.grantedRewardIdentities)) {
            return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: `rewards.${record.missionId}.completions` };
          }
        } else {
          if (failuresByAttempt.has(attempt.attempt) || completionsByAttempt.has(attempt.attempt)) {
            return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: `rewards.${record.missionId}` };
          }
        }
      }
    }
    for (const rewardState of rewardsSnap.missionStates) {
      const meta = allMetaById.get(rewardState.missionId);
      if (!meta) return { ok: false, reason: CAMPAIGN_REASONS.MISSION_NOT_FOUND, field: 'rewards.missionStates' };
      const record = decodedRecords.get(recordKey(rewardState.namespace, rewardState.missionId));
      if (!record) {
        if ((rewardState.failures?.length ?? 0) > 0 || (rewardState.completions?.length ?? 0) > 0) {
          return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: 'rewards.missionStates' };
        }
        continue;
      }
      for (const failure of rewardState.failures ?? []) {
        const attempt = record.attempts.get(failure.attempt);
        if (!attempt || attempt.status !== 'FAILED' || attempt.rewardsFailureTick !== failure.tick) {
          return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: 'rewards.missionStates.failures' };
        }
      }
      for (const completion of rewardState.completions ?? []) {
        const attempt = record.attempts.get(completion.attempt);
        if (!attempt || attempt.status !== 'COMPLETED' || attempt.instanceId !== completion.instanceId) {
          return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: 'rewards.missionStates.completions' };
        }
        if (!attemptByCompletionInstanceId.has(completion.instanceId)) {
          return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: 'rewards.missionStates.completions' };
        }
      }
    }

    // Journal validation.
    const rawJournal = f.get('journal');
    if (!Array.isArray(rawJournal) || rawJournal.length > CAMPAIGN_JOURNAL_LIMIT) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: 'journal' };
    }
    const journal = [];
    for (let index = 0; index < rawJournal.length; index += 1) {
      const path = `journal[${index}]`;
      const op = inspectPlainRecord(rawJournal[index]);
      if (!op.ok) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: path };
      const opName = op.fields.get('op');
      if (opName === 'SETTLE') {
        const allowed = [
          'op', 'namespace', 'missionId', 'instanceId', 'definitionVersion', 'attempt',
          'closedTick', 'settledTick', 'status', 'reason', 'paid', 'rewardIdentities',
          'grantedRewardIdentities', 'skippedRewardIds',
        ];
        for (const name of op.names) {
          if (!allowed.includes(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.${name}` };
        }
        for (const name of allowed) {
          if (!op.fields.has(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.${name}` };
        }
        const opNs = op.fields.get('namespace');
        const missionId = op.fields.get('missionId');
        const record = decodedRecords.get(recordKey(opNs, missionId));
        const attempt = record ? record.attempts.get(op.fields.get('attempt')) : null;
        if (!record || !attempt || attempt.status !== 'COMPLETED'
          || attempt.instanceId !== op.fields.get('instanceId')
          || attempt.closedTick !== op.fields.get('closedTick')
          || !isNonNegativeSafeInteger(op.fields.get('settledTick'))
          || op.fields.get('settledTick') !== attempt.settlement.settledTick
          || op.fields.get('status') !== attempt.settlement.status
          || op.fields.get('reason') !== attempt.settlement.reason
          || typeof op.fields.get('paid') !== 'boolean'
          || op.fields.get('paid') !== (op.fields.get('status') === 'SETTLED')
          || record.meta.definition.definitionVersion !== op.fields.get('definitionVersion')
          || canonicalStringify(op.fields.get('rewardIdentities')) !== canonicalStringify(attempt.settlement.rewardIdentities)
          || canonicalStringify(op.fields.get('grantedRewardIdentities')) !== canonicalStringify(attempt.settlement.grantedRewardIdentities)
          || canonicalStringify(op.fields.get('skippedRewardIds')) !== canonicalStringify(attempt.settlement.skippedRewardIds)) {
          return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: path };
        }
        journal.push(deepFreeze({
          op: 'SETTLE',
          namespace: opNs,
          missionId,
          instanceId: attempt.instanceId,
          definitionVersion: record.meta.definition.definitionVersion,
          attempt: attempt.attempt,
          closedTick: attempt.closedTick,
          settledTick: op.fields.get('settledTick'),
          status: attempt.settlement.status,
          reason: attempt.settlement.reason,
          paid: op.fields.get('paid'),
          rewardIdentities: [...attempt.settlement.rewardIdentities],
          grantedRewardIdentities: [...attempt.settlement.grantedRewardIdentities],
          skippedRewardIds: [...attempt.settlement.skippedRewardIds],
        }));
      } else if (opName === 'RESET') {
        const allowed = ['op', 'namespace', 'tick', 'closedInstances'];
        for (const name of op.names) {
          if (!allowed.includes(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.${name}` };
        }
        for (const name of allowed) {
          if (!op.fields.has(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.${name}` };
        }
        const resetTick = op.fields.get('tick');
        if (op.fields.get('namespace') !== namespace
          || !isNonNegativeSafeInteger(resetTick) || resetTick > tick) {
          return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: path };
        }
        const rawClosed = op.fields.get('closedInstances');
        if (!Array.isArray(rawClosed) || rawClosed.length > 16) {
          return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.closedInstances` };
        }
        const closedInstances = [];
        for (let closedIndex = 0; closedIndex < rawClosed.length; closedIndex += 1) {
          const entry = inspectPlainRecord(rawClosed[closedIndex]);
          if (!entry.ok) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.closedInstances[${closedIndex}]` };
          const entryKeys = ['namespace', 'missionId', 'instanceId', 'attempt', 'reason'];
          for (const name of entry.names) {
            if (!entryKeys.includes(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.closedInstances[${closedIndex}].${name}` };
          }
          for (const name of entryKeys) {
            if (!entry.fields.has(name)) return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.closedInstances[${closedIndex}].${name}` };
          }
          const closedRecord = decodedRecords.get(recordKey(entry.fields.get('namespace'), entry.fields.get('missionId')));
          const closedAttempt = closedRecord ? closedRecord.attempts.get(entry.fields.get('attempt')) : null;
          if (!closedAttempt || closedAttempt.status !== 'FAILED'
            || closedAttempt.failureReason !== CAMPAIGN_REASONS.SCENARIO_RESET
            || closedAttempt.instanceId !== entry.fields.get('instanceId')
            || entry.fields.get('reason') !== CAMPAIGN_REASONS.SCENARIO_RESET
            || closedAttempt.closedTick !== resetTick) {
            return { ok: false, reason: CAMPAIGN_REASONS.STATE_MISMATCH, field: `${path}.closedInstances[${closedIndex}]` };
          }
          closedInstances.push({
            namespace: entry.fields.get('namespace'),
            missionId: entry.fields.get('missionId'),
            instanceId: entry.fields.get('instanceId'),
            attempt: entry.fields.get('attempt'),
            reason: CAMPAIGN_REASONS.SCENARIO_RESET,
          });
        }
        journal.push(deepFreeze({
          op: 'RESET',
          namespace,
          tick: resetTick,
          closedInstances,
        }));
      } else {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `${path}.op` };
      }
    }

    const rawCounters = f.get('counters');
    const countersInspected = inspectPlainRecord(rawCounters);
    if (!countersInspected.ok || countersInspected.names.length !== CAMPAIGN_COUNTER_KEYS.length) {
      return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: 'counters' };
    }
    const decodedCounters = createCampaignCounters();
    for (const name of CAMPAIGN_COUNTER_KEYS) {
      if (!countersInspected.fields.has(name)) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `counters.${name}` };
      }
      const value = countersInspected.fields.get(name);
      if (!isNonNegativeSafeInteger(value)) {
        return { ok: false, reason: CAMPAIGN_REASONS.SNAPSHOT_INVALID, field: `counters.${name}` };
      }
      decodedCounters[name] = value;
    }

    return {
      ok: true,
      decoded: {
        tick,
        lastFactTick,
        trackerSnapshot: trackerSnap,
        rewardsSnapshot: rewardsSnap,
        records: decodedRecords,
        journal,
        counters: decodedCounters,
        rawSnapshot: rawSnapshot,
      },
    };
  }

  function restore(rawSnapshot) {
    const checked = validateCampaignSnapshot(rawSnapshot, clock);
    if (!checked.ok) {
      return snapshotRefuse(checked.reason, checked.field, { nestedReason: checked.nestedReason });
    }
    const decoded = checked.decoded;
    // Progression is monotone: previously granted rewards and completed stages
    // cannot disappear in a later snapshot.
    const currentRewards = rewards.rewards();
    const newRewardIdentities = new Set(decoded.rewardsSnapshot.rewards.map((row) => row.rewardIdentity));
    for (const row of currentRewards) {
      if (!newRewardIdentities.has(row.rewardIdentity)) {
        return snapshotRefuse(CAMPAIGN_REASONS.REGRESSION, 'rewards', { rewardIdentity: row.rewardIdentity });
      }
    }
    for (const stage of catalog.stages) {
      const currentRecord = records.get(recordKey(namespace, stage.missionId));
      if (currentRecord && currentRecord.completed === true) {
        const nextRecord = decoded.records.get(recordKey(namespace, stage.missionId));
        if (!nextRecord || nextRecord.completed !== true) {
          return snapshotRefuse(CAMPAIGN_REASONS.REGRESSION, 'missions.completed', { missionId: stage.missionId });
        }
      }
    }
    if (decoded.tick < clock) {
      return snapshotRefuse(CAMPAIGN_REASONS.STALE_SNAPSHOT, 'tick');
    }
    const previousTracker = tracker.snapshot();
    const previousRewards = rewards.snapshot();
    const trackerRestored = tracker.restore(decoded.trackerSnapshot);
    if (!trackerRestored.ok) {
      return snapshotRefuse(CAMPAIGN_REASONS.SNAPSHOT_INVALID, 'tracker', { nestedReason: trackerRestored.reason });
    }
    const rewardsRestored = rewards.restore(decoded.rewardsSnapshot);
    if (!rewardsRestored.ok) {
      tracker.restore(previousTracker);
      return snapshotRefuse(CAMPAIGN_REASONS.SNAPSHOT_INVALID, 'rewards', { nestedReason: rewardsRestored.reason });
    }
    // Commit campaign-level state atomically.
    const nextRecords = new Map();
    const nextIndex = new Map();
    for (const [key, record] of decoded.records) {
      const newRecord = {
        namespace: record.namespace,
        missionId: record.missionId,
        meta: record.meta,
        stageIndex: record.stageIndex,
        attempts: new Map(),
        completed: record.completed,
        completedTick: record.completedTick,
      };
      for (const [attemptNumber, attempt] of record.attempts) {
        const state = {
          attempt: attempt.attempt,
          instanceId: attempt.instanceId,
          startedTick: attempt.startedTick,
          deadlineTick: attempt.deadlineTick,
          status: attempt.status,
          failureReason: attempt.failureReason,
          closedTick: attempt.closedTick,
          failureRecorded: attempt.failureRecorded,
          rewardsFailureTick: attempt.rewardsFailureTick,
          settlementError: attempt.settlementError ? { ...attempt.settlementError } : null,
          settlement: attempt.settlement ? {
            status: attempt.settlement.status,
            reason: attempt.settlement.reason,
            settledTick: attempt.settlement.settledTick,
            closedTick: attempt.settlement.closedTick,
            rewardIdentities: [...attempt.settlement.rewardIdentities],
            grantedRewardIdentities: [...attempt.settlement.grantedRewardIdentities],
            grantedRewardIds: [...attempt.settlement.grantedRewardIds],
            skippedRewardIds: [...attempt.settlement.skippedRewardIds],
            xpCredits: attempt.settlement.xpCredits.map((credit) => ({ ...credit })),
          } : null,
          gate: {
            selections: attempt.gate.selections.map((entry) => ({ ...entry })),
            dropoffs: attempt.gate.dropoffs.map((entry) => ({ ...entry })),
            activations: attempt.gate.activations.map((entry) => ({ ...entry })),
            inspections: attempt.gate.inspections.map((entry) => ({ ...entry })),
            evaluation: attempt.gate.evaluation ? { ...attempt.gate.evaluation } : null,
            lastEvaluation: attempt.gate.lastEvaluation ? { ...attempt.gate.lastEvaluation } : null,
          },
        };
        newRecord.attempts.set(attemptNumber, state);
        nextIndex.set(state.instanceId, { record: newRecord, state });
      }
      nextRecords.set(key, newRecord);
    }
    records = nextRecords;
    attemptIndex = nextIndex;
    journalOps = decoded.journal.map((operation) => operation);
    clock = decoded.tick;
    lastFactTick = decoded.lastFactTick;
    for (const key of CAMPAIGN_COUNTER_KEYS) counters[key] = decoded.counters[key];
    return deepFreeze({
      ok: true,
      restored: true,
      status: 'RESTORED',
      reason: null,
      tick: clock,
      records: records.size,
      journalOperations: journalOps.length,
      completedStages: catalog.stages.filter((stage) => records.get(recordKey(namespace, stage.missionId))?.completed === true).length,
    });
  }

  const controller = {
    get version() { return CAMPAIGN_VERSION; },
    get schemaVersion() { return CAMPAIGN_SCHEMA_VERSION; },
    get namespace() { return namespace; },
    get comfortNamespace() { return CAMPAIGN_COMFORT_NAMESPACE; },
    get definitionVersion() { return catalog.definitionVersion; },
    get catalogDigest() { return tracker.catalogDigest; },
    get tick() { return clock; },
    get lastFactTick() { return lastFactTick; },
    start,
    replay,
    advance,
    ingestEvent,
    observeTaxiSelection,
    observeInspection,
    submitEvaluation,
    abandon,
    reset,
    readModel,
    getStage,
    rewardProgress,
    rewardRows() { return rewards.rewards(); },
    unlocks() { return rewards.unlocks(); },
    getGrantedReward(identity) { return rewards.getGrantedReward(identity); },
    isRewardGranted(identity) { return rewards.isRewardGranted(identity); },
    hasCapability(capability) { return rewards.hasCapability(capability); },
    journal,
    snapshot,
    restore,
    stats,
  };
  return Object.freeze(controller);
}

export const CAMPAIGN_REASON_VALUES = Object.freeze(Object.values(CAMPAIGN_REASONS));
export const CAMPAIGN_EVALUATOR_SCHEMA_VALUES = Object.freeze(Object.values(CAMPAIGN_EVALUATOR_SCHEMAS));
export const CAMPAIGN_GATE_KIND_VALUES = Object.freeze(Object.values(CAMPAIGN_GATE_KINDS));
export const CAMPAIGN_INSPECTION_TARGET_VALUES = Object.freeze(Object.values(CAMPAIGN_INSPECTION_TARGETS));
