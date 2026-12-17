/**
 * Serial learning worker, bounded job queue and live learning loop (PBI 297).
 *
 * Invariants: pure deterministic CPU ES module with no DOM, renderer, audio,
 * wall clock, timers, network, `Math.random`, per-tick JSON or hidden global.
 * All timing uses the authoritative fixed 120 Hz tick (`ticks / 120`) or
 * explicitly simulated tick spans supplied by the host. A worker task is one
 * bounded synchronous slice (at most 4096 episodes / 1 MiB by default) that
 * decodes a validated job request, checks the unpublished estimator candidate
 * against the catalog and returns a frozen blend proposal. The worker never
 * mutates live physics state, evidence or the profile store on behalf of a job
 * outside the serial composition outcome handler; it composes at most one new
 * immutable profile version per job outcome through the injected PBI 296 store.
 *
 * Queue contract: submission is synchronous and returns QUEUED with a ticket,
 * or REJECTED/BACKPRESSURE with a closed reason. Dispatch is coalesced into a
 * microtask (or driven explicitly with `step`/`drain`) so same-tick submissions
 * are sorted by intervention `order`, not arrival. One job is active at a time
 * and is handed to the optional shared `governor` port once; the next job starts
 * only after a terminal outcome. Default bounds are 8 pending jobs, 16 MiB queue
 * bytes, 256 proposals per epoch, 4096 episodes / 1 MiB per request and bounded
 * outcome/explanation histories. A new generation cancels older queued/active
 * jobs via the governor and late results cannot compose. Same-generation
 * proposals are folded into an epoch ledger and recomposed serially in order;
 * a lower-order late proposal is placed before higher orders, never dropped or
 * overwritten in parallel. `dispose()` never disposes the shared governor.
 *
 * Closed pipeline statuses: COMPOSED, RECOMPOSED, NO_CHANGE,
 * INSUFFICIENT_EVIDENCE, DEDUPLICATED, SKIPPED_MANUAL, SKIPPED_INELIGIBLE,
 * SKIPPED_INCOMPLETE, STALE_JOB and FAILED. Closed job states: QUEUED, RUNNING,
 * COMPLETED, CANCELLED, STALE and FAILED. Every domain rejection keeps its real
 * code and detail; no third status or partial version exists. Stale epoch,
 * profile, base, player, session or world results are refused before publish
 * with a specific code and explanation. Pause suspends dispatch and cancels an
 * active job; session reset cancels every queued/active job and clears the
 * generation ledger, leaving no orphan RUNNING job.
 *
 * Live loop contract: `createLiveLearningLoop` projects a closed eligible
 * LEARNING segment through the shared evidence ledger, deterministic live key
 * selection (STOP facts first, then signals/following/longitudinal, urban speed
 * and residential speed; one key per segment), the PBI 295 estimator and the
 * job request. Store dedup returns DEDUPLICATED with the existing version and
 * creates no job/activation; pending duplicate segments are refused with
 * SEGMENT_DUPLICATE. Publication is only performed through the injected PBI 296
 * activation controller: an accepted composition is published for the next
 * common tick (`tick + 1`), a pending command defers a later head to the next
 * boundary, and a PUBLISHED notification is emitted only from a real APPLIED
 * activation result with an explicit `{ published: true, versionId }` payload.
 * Before real activation every composed result is a RESULT notification labeled
 * exactly `candidate validat, nu publicat` and `published: false`. When an
 * activation applies, the live learning base is adopted to the newly active
 * version without changing the learning epoch or creating a version.
 *
 * Feedback contract: persistent explanations are strict frozen snapshots with
 * closed statuses and deterministic summaries/signatures; transient
 * notifications are validated events with identity, max four missing items,
 * max three visible rows, kind dedup windows, injected-clock expiry and bounded
 * event/dedup memory. Both consume only real pipeline results.
 *
 * Exports:
 * - vocabularies/limits: `LEARNING_VERSION`, `LEARNING_SCHEMA_VERSION`,
 *   `LEARNING_UNITS`, `LEARNING_TICK_HZ`, `LEARNING_FIXED_DT`,
 *   `LEARNING_LIMITS`, `PIPELINE_STATUSES`, `JOB_STATES`,
 *   `LEARNING_REASONS`, `NOTIFICATION_STATES`, `NOTIFICATION_LABELS`,
 *   `NOTIFICATION_SYMBOLS`, `EXPLANATION_STATUSES`,
 *   `EXPLANATION_NO_CHANGE_REASONS`, `EXPLANATION_CONFIDENCE_STATES`,
 *   `LIVE_KEY_PRIORITY`;
 * - pure helpers: `deriveGenerationKey`, `deriveJobKey`,
 *   `deriveNotificationEventId`, `createNotificationEvent`,
 *   `validateNotificationEvent`, `createNotificationFeed`,
 *   `buildMissingEvidenceItems`, `createLearningExplanation`,
 *   `validateLearningJobRequest`, `runLearningWorkerTask`;
 * - stateful factories: `createLearningWorker`, `createLiveLearningLoop`.
 */

import { TICK_HZ, FIXED_DT } from './events.js';
import {
  PARAMETER_CATALOG_VERSION,
  PARAMETER_SCHEMA_VERSION,
  PARAMETER_UNITS,
  V1_PARAMETER_KEYS,
  getParameter,
} from './parameters.js';
import {
  EVIDENCE_REASONS,
  EVIDENCE_STATES,
  createEvidenceLedger,
} from './evidence.js';
import {
  ESTIMATOR_REASONS,
  ESTIMATOR_STATUS,
  estimateKey,
  validateEstimatorCandidate,
} from './estimators.js';
import {
  PROFILE_ACTIVATION_ORIGINS,
  PROFILE_BLEND_STATES,
  PROFILE_CONFIDENCE_STATES,
  PROFILE_LEARNING_VALIDATOR_DEFAULT,
  PROFILE_REASONS,
  ProfileValidationError,
  blendProfileUpdate,
  validateProfileDelta,
} from './profiles.js';

export const LEARNING_VERSION = '297-learning-v1';
export const LEARNING_SCHEMA_VERSION = 1;
export const LEARNING_UNITS = PARAMETER_UNITS;
export const LEARNING_TICK_HZ = TICK_HZ;
export const LEARNING_FIXED_DT = FIXED_DT;

export const LEARNING_LIMITS = Object.freeze({
  maxPending: 8,
  maxQueueBytes: 16 * 1024 * 1024,
  maxProposalsPerEpoch: 256,
  maxPayloadEpisodes: 4096,
  maxPayloadBytes: 1024 * 1024,
  maxHistory: 128,
  maxHistoryMax: 1024,
  maxExplanations: 128,
  maxGenerations: 64,
  maxSeenSegments: 512,
  maxMissingItems: 4,
  maxMissingContexts: 16,
  maxReasons: 12,
  maxContexts: 16,
  maxSourceSegments: 32,
  idCodeUnits: 256,
  reasonCodeUnits: 512,
  detailCodeUnits: 512,
  notificationMaxVisible: 3,
  notificationMaxDedupKeys: 48,
  notificationMaxEventIds: 48,
  notificationDedupWindowTicks: 3600,
  notificationExpireTicks: 1800,
  notificationStaleExpireTicks: 480,
});

function enumOf(names) {
  const out = {};
  for (const name of names) out[name] = name;
  return Object.freeze(out);
}

export const PIPELINE_STATUSES = enumOf([
  'COMPOSED',
  'RECOMPOSED',
  'NO_CHANGE',
  'INSUFFICIENT_EVIDENCE',
  'DEDUPLICATED',
  'SKIPPED_MANUAL',
  'SKIPPED_INELIGIBLE',
  'SKIPPED_INCOMPLETE',
  'STALE_JOB',
  'FAILED',
]);
const PIPELINE_STATUS_SET = new Set(Object.values(PIPELINE_STATUSES));

export const JOB_STATES = enumOf([
  'QUEUED',
  'RUNNING',
  'COMPLETED',
  'CANCELLED',
  'STALE',
  'FAILED',
]);
const JOB_TERMINAL_STATE_SET = new Set([
  JOB_STATES.COMPLETED,
  JOB_STATES.CANCELLED,
  JOB_STATES.STALE,
  JOB_STATES.FAILED,
]);

export const NOTIFICATION_STATES = enumOf([
  'ANALYZING',
  'RESULT',
  'NO_CHANGE',
  'INSUFFICIENT_EVIDENCE',
  'ERROR',
  'REJECTED',
  'CANCELLED',
  'INVALIDATED',
  'STALE',
  'PUBLISHED',
]);
const NOTIFICATION_STATE_SET = new Set(Object.values(NOTIFICATION_STATES));

export const NOTIFICATION_LABELS = Object.freeze({
  ANALYZING: 'se analizează',
  RESULT: 'candidate validat, nu publicat',
  NO_CHANGE: 'nicio modificare justificată',
  INSUFFICIENT_EVIDENCE: 'dovezi insuficiente',
  ERROR: 'eroare de analiză',
  REJECTED: 'candidat respins',
  CANCELLED: 'analiză anulată',
  INVALIDATED: 'analiză invalidată',
  STALE: 'rezultat tardiv ignorat',
  PUBLISHED: 'profil publicat',
});

export const NOTIFICATION_SYMBOLS = Object.freeze({
  ANALYZING: '…',
  RESULT: '✓',
  NO_CHANGE: '–',
  INSUFFICIENT_EVIDENCE: '!',
  ERROR: '✕',
  REJECTED: '⊘',
  CANCELLED: '⏹',
  INVALIDATED: '↻',
  STALE: '⏱',
  PUBLISHED: '▶',
});

export const EXPLANATION_STATUSES = enumOf([
  'CHANGED',
  'NO_CHANGE',
  'INSUFFICIENT_EVIDENCE',
  'REJECTED',
  'ERROR',
]);
const EXPLANATION_STATUS_SET = new Set(Object.values(EXPLANATION_STATUSES));

export const EXPLANATION_NO_CHANGE_REASONS = enumOf([
  'NO_NEW_EVIDENCE',
  'WEAK_EVIDENCE',
  'BELOW_THRESHOLD',
  'UNCHANGED_ESTIMATE',
]);
const EXPLANATION_NO_CHANGE_REASON_SET = new Set(Object.values(EXPLANATION_NO_CHANGE_REASONS));

export const EXPLANATION_CONFIDENCE_STATES = Object.freeze({
  UNOBSERVED: 'UNOBSERVED',
  WEAK: 'WEAK',
  ZERO: 'ZERO',
  OBSERVED: 'OBSERVED',
});
const EXPLANATION_CONFIDENCE_SET = new Set(Object.values(EXPLANATION_CONFIDENCE_STATES));
const UNCERTAINTY_STATE_SET = new Set(['NONE', 'LOW', 'MODERATE', 'HIGH']);
const QUALITY_LEVEL_SET = new Set(['NONE', 'LOW', 'MODERATE', 'HIGH']);

export const LEARNING_REASONS = enumOf([
  'INVALID_INPUT',
  'INVALID_OPTIONS',
  'INVALID_REQUEST',
  'INVALID_FIELD',
  'UNKNOWN_FIELD',
  'MISSING_FIELD',
  'NON_PLAIN_OBJECT',
  'IDENTITY_INVALID',
  'EPOCH_INVALID',
  'MODE_INVALID',
  'TICK_ORDER',
  'MANUAL_SEGMENT_NOT_LEARNABLE',
  'AUTO_SEGMENT_NOT_LEARNABLE',
  'SEGMENT_INELIGIBLE',
  'PARAMETER_UNKNOWN',
  'PARAMETER_NOT_LEARNING_TARGET',
  'INVALID_EVIDENCE',
  'INVALID_EPISODES',
  'INVALID_CANDIDATE',
  'CANDIDATE_KEY_MISMATCH',
  'PAYLOAD_TOO_LARGE',
  'QUEUE_FULL',
  'QUEUE_BYTES',
  'BACKPRESSURE',
  'PROPOSAL_LIMIT',
  'ORDER_CONFLICT',
  'SEGMENT_DUPLICATE',
  'BASE_VALUE_MISMATCH',
  'VALUE_NOT_FINITE',
  'VALUE_OUT_OF_RANGE',
  'DISPOSED',
  'PAUSED',
  'SESSION_RESET',
  'CANCELLED',
  'CANCELLED_BY_PROFILE_CHANGE',
  'RESET',
  'SEGMENT_NOT_CLOSED',
  'SEGMENT_INCOMPLETE',
  'SEGMENT_READS_MISSING',
  'SEGMENT_READS_INVALID',
  'SEGMENT_READS_TOO_LARGE',
  'STALE_JOB',
  'STALE_EPOCH',
  'STALE_PROFILE',
  'STALE_BASE',
  'STALE_PLAYER',
  'STALE_SESSION',
  'STALE_WORLD',
  'STALE_GENERATION',
  'LATE_RESULT',
  'COMPOSITION_REJECTED',
  'STORE_REJECTED',
  'BASE_NOT_FOUND',
  'PUBLICATION_REJECTED',
  'PUBLICATION_FAILED',
  'ACTIVATION_PENDING',
  'ACTIVATION_REJECTED',
  'PUBLISHED_REQUIRES_PUBLICATION',
  'NOTIFICATION_INVALID',
  'FEED_DISPOSED',
  'SKIPPED_MANUAL',
  'SKIPPED_INELIGIBLE',
  'SKIPPED_INCOMPLETE',
  'NO_CHANGE',
  'INSUFFICIENT_EVIDENCE',
  'WORKER_ERROR',
  'UNKNOWN_NOTIFICATION_STATE',
  'INVALID_EXPLANATION',
  'INVALID_NOTIFICATION',
  'MISSING_CONTEXT',
  'WORKER_RESULT_INVALID',
  'UNSUPPORTED_ASYNC_GOVERNOR',
  'NO_NEW_EVIDENCE',
  'WEAK_EVIDENCE',
  'BELOW_THRESHOLD',
  'UNCHANGED_ESTIMATE',
]);
const LEARNING_REASON_SET = new Set(Object.values(LEARNING_REASONS));
const DOMAIN_REASON_SET = new Set([
  ...Object.values(LEARNING_REASONS),
  ...Object.values(PROFILE_REASONS),
  ...Object.values(ESTIMATOR_REASONS),
  ...Object.values(EVIDENCE_REASONS),
]);
const ERROR_REASON_FORBIDDEN = new Set(['PUBLISHED', 'SUCCESS', 'LEARNED']);

export const LIVE_KEY_PRIORITY = Object.freeze([
  'stop_full_probability',
  'stop_dwell_time',
  'stop_line_offset',
  'red_stop_probability',
  'red_stop_line_offset',
  'late_red_brake_threshold',
  'green_start_delay',
  'yield_time_gap',
  'lane_change_front_gap',
  'lane_change_back_gap',
  'lane_change_speed_gain',
  'lane_change_cooldown',
  'following_time_headway',
  'following_min_gap',
  'queue_standstill_gap',
  'following_speed_gain',
  'brake_reaction_delay',
  'speed_delta_urban',
  'speed_delta_residential',
  'curve_lateral_accel',
  'intersection_approach_speed',
  'desired_acceleration',
  'comfort_deceleration',
  'acceleration_jerk',
]);

/* -------------------------------------------------------------------------- */
/* Generic deterministic helpers                                              */
/* -------------------------------------------------------------------------- */

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isBoundedId(value, maxLength = LEARNING_LIMITS.idCodeUnits) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !/[\u0000-\u001f\u007f]/.test(value)
    && value.trim().length > 0;
}

function isBoundedText(value, maxLength = LEARNING_LIMITS.reasonCodeUnits) {
  return typeof value === 'string' && value.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(value);
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function normalizeZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function roundTo(value, digits = 4) {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) deepFreeze(value[index], seen);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

function cloneValue(value) {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'number' ? normalizeZero(value) : value;
  }
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let index = 0; index < value.length; index += 1) out[index] = cloneValue(value[index]);
    return out;
  }
  const out = {};
  for (const key of Object.keys(value)) out[key] = cloneValue(value[key]);
  return out;
}

function copyFrozen(value) {
  if (value === null || value === undefined) return null;
  return deepFreeze(cloneValue(value));
}

function canonicalJSON(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJSON(entry)).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort(compareCodeUnits);
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJSON(value[key])}`).join(',')}}`;
  }
  return 'null';
}

function fnv1a64Hex(text) {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < text.length; index += 1) {
    let code = text.charCodeAt(index);
    if (code > 0x7f) {
      // UTF-8 bytes for deterministic cross-platform hashing.
      const encoded = unescape(encodeURIComponent(text[index]));
      for (let byteIndex = 0; byteIndex < encoded.length; byteIndex += 1) {
        hash ^= BigInt(encoded.charCodeAt(byteIndex));
        hash = (hash * prime) & mask;
      }
      continue;
    }
    hash ^= BigInt(code);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

function utf8ByteLength(text) {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

function safeDetail(error) {
  if (typeof error === 'string') return error.slice(0, LEARNING_LIMITS.detailCodeUnits);
  if (error && typeof error.message === 'string') return error.message.slice(0, LEARNING_LIMITS.detailCodeUnits);
  return 'worker error';
}

function resolveTickArg(input, fallback, { allowMissing = true } = {}) {
  let raw = input;
  if (raw !== undefined && raw !== null && isPlainObject(raw) && Object.prototype.hasOwnProperty.call(raw, 'tick')) {
    raw = raw.tick;
  }
  if (raw === undefined || raw === null) {
    if (allowMissing) return fallback;
    throw new TypeError('tick must be a non-negative safe integer');
  }
  if (!isNonNegativeSafeInteger(raw)) {
    throw new RangeError('tick must be a non-negative safe integer');
  }
  return raw;
}

function readNonNegativeIntegerOption(value, name, min, max, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || (max !== null && value > max)) {
    const range = max === null ? `>= ${min}` : `${min}..${max}`;
    throw new RangeError(`${name} must be an integer in ${range}`);
  }
  return value;
}

function readBooleanOption(value, name, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new TypeError(`${name} must be a boolean`);
  return value;
}

function pushUnique(list, value) {
  if (typeof value === 'string' && value.length > 0 && !list.includes(value)) list.push(value);
  return list;
}

function uniqueStrings(values, max = LEARNING_LIMITS.maxReasons) {
  const out = [];
  if (!Array.isArray(values)) return out;
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0 && isBoundedText(value, LEARNING_LIMITS.reasonCodeUnits)) {
      pushUnique(out, value);
    }
    if (out.length >= max) break;
  }
  return out;
}

function emptyLearningCounters() {
  return {
    submitted: 0,
    queued: 0,
    rejected: 0,
    backpressure: 0,
    queueFull: 0,
    queueBytes: 0,
    proposalLimit: 0,
    duplicateSegments: 0,
    orderConflicts: 0,
    baseValueMismatches: 0,
    payloadRejected: 0,
    completed: 0,
    cancelled: 0,
    stale: 0,
    failed: 0,
    versionsCreated: 0,
    recompositions: 0,
    storeDeriveCalls: 0,
    workerSlices: 0,
    workerErrors: 0,
    microtaskDispatches: 0,
    outcomesRecorded: 0,
    outcomesDropped: 0,
    explanationsDropped: 0,
    jobsPruned: 0,
  };
}

function emptyLearningCost() {
  return {
    payloadBytesQueuedTotal: 0,
    payloadBytesProcessed: 0,
    episodesProcessed: 0,
    candidateValidations: 0,
    workerBlendCalls: 0,
    compositionBlendCalls: 0,
    storeDeriveCalls: 0,
    versionsCreated: 0,
    jobsComposed: 0,
  };
}

function emptyLearningTimings() {
  return {
    samples: 0,
    queueWaitTicksTotal: 0,
    queueWaitTicksMax: 0,
    queueWaitTicksLast: 0,
    governorServiceTicksTotal: 0,
    governorServiceTicksMax: 0,
    governorServiceTicksLast: 0,
    endToEndTicksTotal: 0,
    endToEndTicksMax: 0,
    endToEndTicksLast: 0,
    last: null,
  };
}

/* -------------------------------------------------------------------------- */
/* Keys and identities                                                        */
/* -------------------------------------------------------------------------- */

export function deriveGenerationKey(input) {
  if (!isPlainObject(input)) return null;
  const profileId = input.profileId;
  const learningEpoch = input.learningEpoch;
  const baseVersionId = input.baseVersionId;
  if (!isBoundedId(profileId) || !isNonNegativeSafeInteger(learningEpoch) || !isBoundedId(baseVersionId)) {
    return null;
  }
  return `gen:${profileId}:${learningEpoch}:${baseVersionId}`;
}

export function deriveJobKey(input) {
  if (!isPlainObject(input)) return null;
  const segmentId = input.segmentId;
  const order = input.order;
  if (!isBoundedId(segmentId) || !isNonNegativeSafeInteger(order)) return null;
  return `job:${segmentId}:${order}`;
}

export function deriveNotificationEventId(input) {
  if (!isPlainObject(input)) return null;
  const generationKey = input.generationKey;
  const jobKey = input.jobKey;
  const state = input.state;
  const tick = input.tick;
  const sequence = input.sequence ?? 0;
  if (!isBoundedId(generationKey) || !isBoundedId(jobKey)
    || typeof state !== 'string' || !NOTIFICATION_STATE_SET.has(state)
    || !isNonNegativeSafeInteger(tick) || !isNonNegativeSafeInteger(sequence)) {
    return null;
  }
  return `evt:${fnv1a64Hex(`${generationKey}|${jobKey}|${state}|${tick}|${sequence}`)}`;
}

/* -------------------------------------------------------------------------- */
/* Persistent explanations                                                    */
/* -------------------------------------------------------------------------- */

function normalizeExplanationContextList(raw, reason = LEARNING_REASONS.INVALID_EXPLANATION) {
  if (raw === undefined || raw === null) return { ok: true, list: [] };
  if (!Array.isArray(raw)) return { ok: false, reason };
  const out = [];
  for (let index = 0; index < raw.length; index += 1) {
    if (!(index in raw) || !isBoundedId(raw[index], LEARNING_LIMITS.reasonCodeUnits)) {
      return { ok: false, reason };
    }
    if (!out.includes(raw[index])) out.push(raw[index]);
    if (out.length > LEARNING_LIMITS.maxMissingContexts) return { ok: false, reason };
  }
  return { ok: true, list: out };
}

function normalizeExplanationChanges(rawChanges) {
  if (rawChanges === undefined || rawChanges === null) return { ok: true, list: [] };
  if (!Array.isArray(rawChanges) || rawChanges.length > V1_PARAMETER_KEYS.length) {
    return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes' };
  }
  const seen = new Set();
  const out = [];
  for (let index = 0; index < rawChanges.length; index += 1) {
    if (!(index in rawChanges) || !isPlainObject(rawChanges[index])) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes' };
    }
    const raw = rawChanges[index];
    const key = raw.key;
    const definition = typeof key === 'string' ? getParameter(key) : null;
    if (definition === null || definition.stage !== 'M' || definition.initialLearningTarget !== true) {
      return { ok: false, reason: LEARNING_REASONS.PARAMETER_NOT_LEARNING_TARGET, field: 'changes.key' };
    }
    if (seen.has(key)) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes.key' };
    }
    seen.add(key);
    const unit = raw.unit;
    if (unit !== definition.unit) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes.unit' };
    }
    const previousValue = raw.previousValue !== undefined ? raw.previousValue : raw.oldValue;
    const nextValue = raw.nextValue !== undefined ? raw.nextValue : raw.newValue;
    if (!isFiniteNumber(previousValue) || !isFiniteNumber(nextValue)) {
      return { ok: false, reason: LEARNING_REASONS.VALUE_NOT_FINITE, field: 'changes.values' };
    }
    if (previousValue < definition.min || previousValue > definition.max
      || nextValue < definition.min || nextValue > definition.max) {
      return { ok: false, reason: LEARNING_REASONS.VALUE_OUT_OF_RANGE, field: 'changes.values' };
    }
    if (Object.is(previousValue, nextValue)) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes.delta' };
    }
    const evidenceCount = raw.evidenceCount;
    if (!isFiniteNumber(evidenceCount) || evidenceCount <= 0) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes.evidenceCount' };
    }
    const quality = raw.quality;
    if (!isFiniteNumber(quality) || quality < 0 || quality > 1) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes.quality' };
    }
    const uncertainty = raw.uncertainty;
    if (typeof uncertainty !== 'string' || !UNCERTAINTY_STATE_SET.has(uncertainty)) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes.uncertainty' };
    }
    const confidence = raw.confidence ?? raw.confidenceState;
    if (typeof confidence !== 'string' || !EXPLANATION_CONFIDENCE_SET.has(confidence)) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes.confidence' };
    }
    if (confidence === EXPLANATION_CONFIDENCE_STATES.UNOBSERVED) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes.confidence' };
    }
    if (confidence === EXPLANATION_CONFIDENCE_STATES.WEAK && (quality !== 0 || uncertainty !== 'HIGH')) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes.confidence' };
    }
    if (confidence === EXPLANATION_CONFIDENCE_STATES.ZERO && nextValue !== 0) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes.confidence' };
    }
    const contextsRaw = raw.contexts;
    if (!Array.isArray(contextsRaw) || contextsRaw.length === 0) {
      return { ok: false, reason: LEARNING_REASONS.MISSING_CONTEXT, field: 'changes.contexts' };
    }
    const contexts = [];
    for (let contextIndex = 0; contextIndex < contextsRaw.length; contextIndex += 1) {
      if (!(contextIndex in contextsRaw) || !isBoundedId(contextsRaw[contextIndex], LEARNING_LIMITS.reasonCodeUnits)) {
        return { ok: false, reason: LEARNING_REASONS.MISSING_CONTEXT, field: 'changes.contexts' };
      }
      pushUnique(contexts, contextsRaw[contextIndex]);
    }
    if (contexts.length > LEARNING_LIMITS.maxContexts) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes.contexts' };
    }
    const sourceSegmentsRaw = raw.sourceSegments ?? [];
    if (!Array.isArray(sourceSegmentsRaw) || sourceSegmentsRaw.length > LEARNING_LIMITS.maxSourceSegments) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes.sourceSegments' };
    }
    const sourceSegments = [];
    for (let segmentIndex = 0; segmentIndex < sourceSegmentsRaw.length; segmentIndex += 1) {
      if (!(segmentIndex in sourceSegmentsRaw)
        || !isBoundedId(sourceSegmentsRaw[segmentIndex], LEARNING_LIMITS.idCodeUnits)) {
        return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes.sourceSegments' };
      }
      pushUnique(sourceSegments, sourceSegmentsRaw[segmentIndex]);
    }
    const reason = typeof raw.reason === 'string' && isBoundedId(raw.reason, LEARNING_LIMITS.reasonCodeUnits)
      ? raw.reason
      : null;
    if (reason === null) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes.reason' };
    }
    const confidenceLevel = raw.confidenceLevel ?? null;
    if (confidenceLevel !== null && (typeof confidenceLevel !== 'string' || !QUALITY_LEVEL_SET.has(confidenceLevel))) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EXPLANATION, field: 'changes.confidenceLevel' };
    }
    out.push(Object.freeze({
      key,
      unit,
      previousValue,
      nextValue,
      delta: normalizeZero(nextValue - previousValue),
      evidenceCount,
      contexts: Object.freeze(contexts),
      quality,
      uncertainty,
      confidence,
      confidenceLevel,
      sourceSegments: Object.freeze(sourceSegments),
      reason,
    }));
  }
  out.sort((left, right) => compareCodeUnits(left.key, right.key));
  return { ok: true, list: out };
}

/**
 * Build a strict persistent explanation snapshot over a real pipeline result.
 * Closed statuses: CHANGED, NO_CHANGE, INSUFFICIENT_EVIDENCE, REJECTED, ERROR.
 * CHANGED requires real changes/versionId; NO_CHANGE uses a closed no-change
 * reason and concrete missing contexts (except UNCHANGED_ESTIMATE);
 * INSUFFICIENT_EVIDENCE requires a reason and concrete missing contexts;
 * REJECTED/ERROR requires a real uppercase reason token (never
 * PUBLISHED/SUCCESS/LEARNED). Summary and FNV-1a signature are deterministic.
 */
export function createLearningExplanation(input) {
  if (!isPlainObject(input)) {
    return deepFreeze({
      ok: false,
      status: EXPLANATION_STATUSES.ERROR,
      reason: LEARNING_REASONS.INVALID_EXPLANATION,
      code: LEARNING_REASONS.INVALID_EXPLANATION,
      detail: 'Explanation input must be a plain object',
      published: false,
    });
  }
  const invalid = (reason, field = null, detail = null) => deepFreeze({
    ok: false,
    status: EXPLANATION_STATUSES.ERROR,
    reason,
    code: reason,
    field,
    detail: detail ?? (field ? `Invalid explanation field ${field}` : 'Invalid explanation input'),
    published: false,
  });
  const identityChecks = [
    ['sessionId', isBoundedId(input.sessionId)],
    ['segmentId', isBoundedId(input.segmentId)],
    ['jobKey', isBoundedId(input.jobKey)],
    ['generationKey', isBoundedId(input.generationKey)],
    ['profileId', isBoundedId(input.profileId)],
    ['worldEpoch', isNonNegativeSafeInteger(input.worldEpoch)],
    ['learningEpoch', isNonNegativeSafeInteger(input.learningEpoch)],
    ['tick', isNonNegativeSafeInteger(input.tick)],
    ['order', isNonNegativeSafeInteger(input.order)],
    ['mode', typeof input.mode === 'string' && input.mode.length > 0 && input.mode.length <= 16],
  ];
  for (const [field, valid] of identityChecks) {
    if (!valid) return invalid(LEARNING_REASONS.IDENTITY_INVALID, field);
  }
  const pipelineStatus = input.pipelineStatus ?? null;
  if (pipelineStatus !== null && !PIPELINE_STATUS_SET.has(pipelineStatus)) {
    return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'pipelineStatus');
  }
  let status = input.status;
  if (status === undefined || status === null) {
    if (pipelineStatus === PIPELINE_STATUSES.COMPOSED || pipelineStatus === PIPELINE_STATUSES.RECOMPOSED) {
      status = EXPLANATION_STATUSES.CHANGED;
    } else if (pipelineStatus === PIPELINE_STATUSES.NO_CHANGE) {
      status = EXPLANATION_STATUSES.NO_CHANGE;
    } else if (pipelineStatus === PIPELINE_STATUSES.INSUFFICIENT_EVIDENCE) {
      status = EXPLANATION_STATUSES.INSUFFICIENT_EVIDENCE;
    } else {
      status = EXPLANATION_STATUSES.ERROR;
    }
  }
  if (typeof status !== 'string' || !EXPLANATION_STATUS_SET.has(status)) {
    return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'status');
  }
  const changesResult = normalizeExplanationChanges(input.changes);
  if (!changesResult.ok) return invalid(changesResult.reason, changesResult.field ?? 'changes');
  const changes = changesResult.list;
  const missingResult = normalizeExplanationContextList(input.missingContexts);
  if (!missingResult.ok) return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'missingContexts');
  const missingContexts = missingResult.list;
  const versionIdRaw = input.versionId ?? null;
  if (versionIdRaw !== null && !isBoundedId(versionIdRaw)) {
    return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'versionId');
  }
  const versionId = versionIdRaw;
  let noChangeReason = input.noChangeReason ?? null;
  if (noChangeReason !== null && !EXPLANATION_NO_CHANGE_REASON_SET.has(noChangeReason)) {
    return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'noChangeReason');
  }
  let reasonRaw = input.reason ?? input.code ?? null;
  if (reasonRaw !== null && reasonRaw !== undefined) {
    if (typeof reasonRaw !== 'string' || !isBoundedText(reasonRaw, LEARNING_LIMITS.reasonCodeUnits)) {
      return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'reason');
    }
  } else {
    reasonRaw = null;
  }
  let detail = input.detail ?? null;
  if (detail !== null && detail !== undefined) {
    if (typeof detail !== 'string') return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'detail');
    detail = detail.slice(0, LEARNING_LIMITS.detailCodeUnits);
  } else {
    detail = null;
  }
  const duplicate = input.duplicate === true;
  const stale = input.stale === true;

  if (status === EXPLANATION_STATUSES.CHANGED) {
    if (changes.length === 0) return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'changes');
    if (versionId === null) return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'versionId');
    if (noChangeReason !== null || detail !== null || (reasonRaw !== null && !LEARNING_REASON_SET.has(reasonRaw))) {
      return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'changed-fields');
    }
    if (reasonRaw !== null && (reasonRaw === 'PUBLISHED' || reasonRaw === 'SUCCESS' || reasonRaw === 'LEARNED')) {
      return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'reason');
    }
  } else if (status === EXPLANATION_STATUSES.NO_CHANGE) {
    if (changes.length !== 0 || versionId !== null) {
      return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'no-change-fields');
    }
    if (noChangeReason === null) return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'noChangeReason');
    if (noChangeReason !== EXPLANATION_NO_CHANGE_REASONS.UNCHANGED_ESTIMATE && missingContexts.length === 0) {
      return invalid(LEARNING_REASONS.MISSING_CONTEXT, 'missingContexts');
    }
    reasonRaw = null;
    detail = detail ?? null;
  } else if (status === EXPLANATION_STATUSES.INSUFFICIENT_EVIDENCE) {
    if (changes.length !== 0 || versionId !== null) {
      return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'insufficient-fields');
    }
    if (noChangeReason !== null) return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'noChangeReason');
    if (reasonRaw === null || typeof reasonRaw !== 'string' || !DOMAIN_REASON_SET.has(reasonRaw)) {
      return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'reason');
    }
    if (missingContexts.length === 0) return invalid(LEARNING_REASONS.MISSING_CONTEXT, 'missingContexts');
  } else {
    if (changes.length !== 0 || versionId !== null) {
      return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'error-fields');
    }
    if (noChangeReason !== null) return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'noChangeReason');
    if (reasonRaw === null || typeof reasonRaw !== 'string' || !DOMAIN_REASON_SET.has(reasonRaw)
      || ERROR_REASON_FORBIDDEN.has(reasonRaw)) {
      return invalid(LEARNING_REASONS.INVALID_EXPLANATION, 'reason');
    }
  }

  const normalizedChanges = Object.freeze(changes.map((change) => Object.freeze({
    ...change,
    contexts: Object.freeze([...change.contexts]),
    sourceSegments: Object.freeze([...change.sourceSegments]),
  })));
  const summaryParts = [];
  if (status === EXPLANATION_STATUSES.CHANGED) {
    summaryParts.push('CHANGED');
    for (const change of normalizedChanges) {
      summaryParts.push(`${change.key}:${change.previousValue}->${change.nextValue}${change.unit}`);
    }
    summaryParts.push(`version:${versionId}`);
  } else if (status === EXPLANATION_STATUSES.NO_CHANGE) {
    summaryParts.push(`NO_CHANGE:${noChangeReason}`);
    summaryParts.push(`missing:${missingContexts.join(',')}`);
  } else if (status === EXPLANATION_STATUSES.INSUFFICIENT_EVIDENCE) {
    summaryParts.push(`INSUFFICIENT_EVIDENCE:${reasonRaw}`);
    summaryParts.push(`missing:${missingContexts.join(',')}`);
  } else {
    summaryParts.push(`${status}:${reasonRaw}`);
    if (detail !== null) summaryParts.push(detail);
  }
  const summary = summaryParts.join(' | ');
  const body = {
    schemaVersion: LEARNING_SCHEMA_VERSION,
    units: LEARNING_UNITS,
    tickHz: LEARNING_TICK_HZ,
    fixedDt: LEARNING_FIXED_DT,
    sessionId: input.sessionId,
    worldEpoch: input.worldEpoch,
    tick: input.tick,
    segmentId: input.segmentId,
    jobKey: input.jobKey,
    generationKey: input.generationKey,
    profileId: input.profileId,
    learningEpoch: input.learningEpoch,
    mode: input.mode,
    order: input.order,
    status,
    pipelineStatus,
    versionId,
    changes: normalizedChanges,
    noChangeReason,
    missingContexts: Object.freeze([...missingContexts]),
    reason: reasonRaw,
    detail,
    duplicate,
    stale,
    summary,
  };
  const signature = fnv1a64Hex(canonicalJSON(body));
  return deepFreeze({
    ok: true,
    published: false,
    ...body,
    signature,
  });
}

/* -------------------------------------------------------------------------- */
/* Transient notifications                                                    */
/* -------------------------------------------------------------------------- */

function normalizeMissingItems(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const items = [];
  const seen = new Set();
  for (let index = 0; index < raw.length; index += 1) {
    if (!(index in raw) || !isPlainObject(raw[index])) return null;
    const item = raw[index];
    const key = item.key;
    if (!isBoundedId(key, LEARNING_LIMITS.idCodeUnits) || seen.has(key)) return null;
    const definition = getParameter(key);
    if (definition === null || definition.stage !== 'M' || definition.initialLearningTarget !== true) return null;
    const state = item.state;
    if (state !== 'UNOBSERVED' && state !== 'WEAK') return null;
    const episodeCount = item.episodeCount;
    if (!isNonNegativeSafeInteger(episodeCount)) return null;
    const label = typeof item.label === 'string' && item.label.length > 0
      && isBoundedText(item.label, LEARNING_LIMITS.reasonCodeUnits)
      ? item.label
      : null;
    if (label === null) return null;
    seen.add(key);
    items.push({ key, label, state, episodeCount });
  }
  if (items.length > LEARNING_LIMITS.maxMissingItems) return null;
  items.sort((left, right) => compareCodeUnits(left.key, right.key));
  return items;
}

const NOTIFICATION_INPUT_FIELDS = new Set([
  'eventId', 'state', 'symbol', 'text', 'published', 'sessionId', 'worldEpoch',
  'segmentId', 'jobKey', 'generationKey', 'profileId', 'learningEpoch', 'tick',
  'mode', 'key', 'order', 'versionId', 'candidateVersionId', 'code', 'reason',
  'detail', 'missingItems', 'publication',
]);

function normalizeNotificationEvent(input, { requirePublication = true } = {}) {
  if (!isPlainObject(input)) return { ok: false, reason: LEARNING_REASONS.INVALID_NOTIFICATION, field: 'event' };
  const fail = (reason, field) => ({ ok: false, reason, field });
  for (const name of Object.keys(input)) {
    if (!NOTIFICATION_INPUT_FIELDS.has(name)) {
      return fail(LEARNING_REASONS.INVALID_NOTIFICATION, name);
    }
  }
  const stateRaw = input.state;
  if (typeof stateRaw !== 'string' || !NOTIFICATION_STATE_SET.has(stateRaw)) {
    return fail(LEARNING_REASONS.UNKNOWN_NOTIFICATION_STATE, 'state');
  }
  const state = stateRaw;
  const checks = [
    ['eventId', isBoundedId(input.eventId)],
    ['sessionId', isBoundedId(input.sessionId)],
    ['worldEpoch', isNonNegativeSafeInteger(input.worldEpoch)],
    ['segmentId', isBoundedId(input.segmentId)],
    ['jobKey', isBoundedId(input.jobKey)],
    ['generationKey', isBoundedId(input.generationKey)],
    ['profileId', isBoundedId(input.profileId)],
    ['learningEpoch', isNonNegativeSafeInteger(input.learningEpoch)],
    ['tick', isNonNegativeSafeInteger(input.tick)],
    ['mode', typeof input.mode === 'string' && input.mode.length > 0 && input.mode.length <= 16],
    ['order', isNonNegativeSafeInteger(input.order)],
    ['key', typeof input.key === 'string' && input.key.length > 0 && input.key.length <= LEARNING_LIMITS.idCodeUnits],
  ];
  for (const [field, valid] of checks) {
    if (!valid) return fail(LEARNING_REASONS.INVALID_NOTIFICATION, field);
  }
  if (input.jobKey !== deriveJobKey({ segmentId: input.segmentId, order: input.order })) {
    return fail(LEARNING_REASONS.INVALID_NOTIFICATION, 'jobKey');
  }
  const generationParts = typeof input.generationKey === 'string' ? input.generationKey.split(':') : [];
  if (generationParts.length < 4 || generationParts[0] !== 'gen'
    || generationParts[1] !== input.profileId
    || generationParts[2] !== String(input.learningEpoch)
    || !isBoundedId(generationParts.slice(3).join(':'))) {
    return fail(LEARNING_REASONS.INVALID_NOTIFICATION, 'generationKey');
  }
  const missingItems = normalizeMissingItems(input.missingItems);
  if (missingItems === null) return fail(LEARNING_REASONS.INVALID_NOTIFICATION, 'missingItems');
  if (state === NOTIFICATION_STATES.INSUFFICIENT_EVIDENCE && missingItems.length === 0) {
    return fail(LEARNING_REASONS.MISSING_CONTEXT, 'missingItems');
  }
  const codeRaw = input.code ?? input.reason ?? null;
  if (codeRaw !== null && codeRaw !== undefined) {
    if (typeof codeRaw !== 'string' || !DOMAIN_REASON_SET.has(codeRaw)) {
      return fail(LEARNING_REASONS.INVALID_NOTIFICATION, 'code');
    }
  }
  const code = codeRaw ?? null;
  if ([NOTIFICATION_STATES.ERROR, NOTIFICATION_STATES.REJECTED, NOTIFICATION_STATES.CANCELLED,
    NOTIFICATION_STATES.INVALIDATED, NOTIFICATION_STATES.STALE].includes(state)) {
    if (code === null || ERROR_REASON_FORBIDDEN.has(code)) {
      return fail(LEARNING_REASONS.INVALID_NOTIFICATION, 'code');
    }
  }
  let detail = input.detail ?? null;
  if (detail !== null) {
    if (typeof detail !== 'string') return fail(LEARNING_REASONS.INVALID_NOTIFICATION, 'detail');
    detail = detail.slice(0, LEARNING_LIMITS.detailCodeUnits);
  }
  const inputPublished = input.published === true;
  let versionId = input.versionId ?? null;
  if (versionId !== null && !isBoundedId(versionId)) {
    return fail(LEARNING_REASONS.INVALID_NOTIFICATION, 'versionId');
  }
  let candidateVersionId = input.candidateVersionId ?? null;
  if (candidateVersionId !== null && !isBoundedId(candidateVersionId)) {
    return fail(LEARNING_REASONS.INVALID_NOTIFICATION, 'candidateVersionId');
  }
  let published = false;
  let publicationPayload = null;
  if (state === NOTIFICATION_STATES.PUBLISHED) {
    if (!requirePublication) {
      if (!inputPublished || versionId === null) {
        return fail(LEARNING_REASONS.PUBLISHED_REQUIRES_PUBLICATION, 'publication');
      }
      publicationPayload = Object.freeze({ published: true, versionId });
    } else {
      const publication = input.publication;
      if (!isPlainObject(publication)
        || publication.published !== true
        || !isBoundedId(publication.versionId)
        || publication.versionId !== versionId
        || !inputPublished) {
        return fail(LEARNING_REASONS.PUBLISHED_REQUIRES_PUBLICATION, 'publication');
      }
      publicationPayload = Object.freeze({
        published: true,
        versionId,
        ...(publication.applied !== undefined ? { applied: publication.applied === true } : {}),
        ...(isNonNegativeSafeInteger(publication.appliedAtTick) ? { appliedAtTick: publication.appliedAtTick } : {}),
        ...(isBoundedId(publication.commandId) ? { commandId: publication.commandId } : {}),
      });
    }
    published = true;
    candidateVersionId = candidateVersionId ?? versionId;
  } else {
    if (inputPublished) return fail(LEARNING_REASONS.PUBLISHED_REQUIRES_PUBLICATION, 'published');
    versionId = null;
  }
  if (state === NOTIFICATION_STATES.RESULT && inputPublished) {
    return fail(LEARNING_REASONS.PUBLISHED_REQUIRES_PUBLICATION, 'published');
  }
  const textBase = NOTIFICATION_LABELS[state];
  let text = textBase;
  if (state === NOTIFICATION_STATES.RESULT && typeof text === 'string') {
    text = textBase;
  } else if (typeof input.text === 'string' && input.text.length > 0) {
    if (state !== NOTIFICATION_STATES.PUBLISHED && input.text.includes('publicat')) {
      return fail(LEARNING_REASONS.PUBLISHED_REQUIRES_PUBLICATION, 'text');
    }
    text = input.text.slice(0, LEARNING_LIMITS.detailCodeUnits);
  }
  const symbol = typeof NOTIFICATION_SYMBOLS[state] === 'string'
    ? NOTIFICATION_SYMBOLS[state]
    : '?';
  return {
    ok: true,
    event: {
      eventId: input.eventId,
      state,
      symbol,
      text,
      published,
      sessionId: input.sessionId,
      worldEpoch: input.worldEpoch,
      segmentId: input.segmentId,
      jobKey: input.jobKey,
      generationKey: input.generationKey,
      profileId: input.profileId,
      learningEpoch: input.learningEpoch,
      tick: input.tick,
      mode: input.mode,
      key: input.key,
      order: input.order,
      versionId,
      candidateVersionId,
      code,
      reason: code,
      detail,
      missingItems: Object.freeze(missingItems.map((item) => Object.freeze({ ...item }))),
      publication: publicationPayload,
    },
  };
}

/**
 * Validate or create a transient notification event. The RESULT state is
 * always labeled exactly `candidate validat, nu publicat` with
 * `published: false`; PUBLISHED requires an explicit real publication payload
 * `{ published: true, versionId }` matching the event version id, never an
 * inferred or candidate-only state.
 */
export function createNotificationEvent(input) {
  const normalized = normalizeNotificationEvent(input);
  if (!normalized.ok) {
    return deepFreeze({
      ok: false,
      status: NOTIFICATION_STATES.ERROR,
      published: false,
      reason: normalized.reason,
      code: normalized.reason,
      field: normalized.field ?? null,
      detail: `Invalid notification${normalized.field ? ` field ${normalized.field}` : ''}`,
      event: null,
    });
  }
  return deepFreeze({
    ok: true,
    event: deepFreeze(normalized.event),
  });
}

export function validateNotificationEvent(event) {
  const normalized = normalizeNotificationEvent(event);
  if (!normalized.ok) {
    return deepFreeze({
      ok: false,
      valid: false,
      reason: normalized.reason,
      code: normalized.reason,
      field: normalized.field ?? null,
    });
  }
  return deepFreeze({ ok: true, valid: true, reason: null, event: deepFreeze(normalized.event) });
}

/**
 * Bounded transient notification feed using an injected tick clock. Keeps at
 * most 3 visible rows (a fourth drops the oldest), deduplicates
 * `segmentId + jobKey + state` for 30 s (3600 ticks), ignores duplicate event
 * ids without a write, expires rows after 15 s (1800 ticks) and STALE after
 * 4 s (480 ticks), and bounds dedup/event-id memory to 48 entries each.
 * It performs no DOM, timer, keyboard or sound work.
 */
export function createNotificationFeed(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('notification feed options must be a plain object');
  const allowed = new Set([
    'maxVisible', 'maxDedupKeys', 'maxEventIds', 'dedupWindowTicks',
    'expireTicks', 'staleExpireTicks',
  ]);
  for (const name of Object.keys(options)) {
    if (!allowed.has(name)) throw new TypeError(`unknown notification feed option "${name}"`);
  }
  const maxVisible = readNonNegativeIntegerOption(
    options.maxVisible, 'maxVisible', 1, 8, LEARNING_LIMITS.notificationMaxVisible,
  );
  const maxDedupKeys = readNonNegativeIntegerOption(
    options.maxDedupKeys, 'maxDedupKeys', 1, 512, LEARNING_LIMITS.notificationMaxDedupKeys,
  );
  const maxEventIds = readNonNegativeIntegerOption(
    options.maxEventIds, 'maxEventIds', 1, 512, LEARNING_LIMITS.notificationMaxEventIds,
  );
  const dedupWindowTicks = readNonNegativeIntegerOption(
    options.dedupWindowTicks, 'dedupWindowTicks', 0, 1_000_000_000, LEARNING_LIMITS.notificationDedupWindowTicks,
  );
  const expireTicks = readNonNegativeIntegerOption(
    options.expireTicks, 'expireTicks', 0, 1_000_000_000, LEARNING_LIMITS.notificationExpireTicks,
  );
  const staleExpireTicks = readNonNegativeIntegerOption(
    options.staleExpireTicks, 'staleExpireTicks', 0, 1_000_000_000, LEARNING_LIMITS.notificationStaleExpireTicks,
  );

  let rows = [];
  const dedupKeys = new Map();
  const eventIds = new Map();
  let disposed = false;
  let lastTick = null;
  let writes = 0;
  const counters = {
    received: 0,
    accepted: 0,
    rejected: 0,
    duplicateEventIds: 0,
    deduplicated: 0,
    droppedOldest: 0,
    expired: 0,
    skippedNoWrite: 0,
  };

  function validateTick(tick) {
    if (!isNonNegativeSafeInteger(tick)) throw new RangeError('tick must be a non-negative safe integer');
    if (lastTick !== null && tick < lastTick) throw new RangeError('tick regressed');
    lastTick = tick;
    return tick;
  }

  function expireRows(tick) {
    if (rows.length === 0) return 0;
    const kept = [];
    let expired = 0;
    for (const row of rows) {
      if (tick >= row.expiresAtTick) expired += 1;
      else kept.push(row);
    }
    if (expired > 0) {
      rows = kept;
      counters.expired += expired;
    }
    return expired;
  }

  function pruneDedup(tick) {
    for (const [key, stamp] of dedupKeys) {
      if (tick - stamp >= dedupWindowTicks) dedupKeys.delete(key);
    }
    while (dedupKeys.size > maxDedupKeys) {
      const oldest = dedupKeys.keys().next().value;
      dedupKeys.delete(oldest);
    }
  }

  function push(eventInput, tickArg) {
    if (disposed) {
      return deepFreeze({
        ok: false, accepted: false, duplicate: false, reason: LEARNING_REASONS.DISPOSED,
        code: LEARNING_REASONS.DISPOSED, visible: rows.length, tick: lastTick,
      });
    }
    const tick = validateTick(resolveTickArg(tickArg, lastTick ?? 0, { allowMissing: false }));
    const validation = validateNotificationEvent(eventInput);
    if (!validation.ok) {
      counters.rejected += 1;
      return deepFreeze({
        ok: false, accepted: false, duplicate: false, reason: LEARNING_REASONS.INVALID_NOTIFICATION,
        code: validation.reason, field: validation.field ?? null, visible: rows.length, tick,
      });
    }
    const event = validation.event;
    counters.received += 1;
    const expiredNow = expireRows(tick);
    if (eventIds.has(event.eventId)) {
      counters.duplicateEventIds += 1;
      counters.skippedNoWrite += 1;
      return deepFreeze({
        ok: true, accepted: false, duplicate: true, deduplicated: false,
        reason: null, event: copyFrozen(event), visible: rows.length, tick, expired: expiredNow,
      });
    }
    // Remember the event id even when kind dedup suppresses the row so a
    // replay of the same event never causes a later write.
    eventIds.set(event.eventId, tick);
    while (eventIds.size > maxEventIds) {
      const oldest = eventIds.keys().next().value;
      eventIds.delete(oldest);
    }
    pruneDedup(tick);
    const kindKey = `${event.segmentId}\u0000${event.jobKey}\u0000${event.state}`;
    const last = dedupKeys.get(kindKey);
    if (last !== undefined && tick - last < dedupWindowTicks) {
      counters.deduplicated += 1;
      counters.skippedNoWrite += 1;
      return deepFreeze({
        ok: true, accepted: false, duplicate: false, deduplicated: true,
        reason: null, event: copyFrozen(event), visible: rows.length, tick, expired: expiredNow,
      });
    }
    dedupKeys.delete(kindKey);
    dedupKeys.set(kindKey, tick);
    while (dedupKeys.size > maxDedupKeys) {
      const oldest = dedupKeys.keys().next().value;
      dedupKeys.delete(oldest);
    }
    let dropped = false;
    while (rows.length >= maxVisible) {
      rows.shift();
      counters.droppedOldest += 1;
      dropped = true;
    }
    const expiresAtTick = tick + (event.state === NOTIFICATION_STATES.STALE ? staleExpireTicks : expireTicks);
    rows.push({ event: copyFrozen(event), receivedAtTick: tick, expiresAtTick });
    counters.accepted += 1;
    writes += 1;
    return deepFreeze({
      ok: true, accepted: true, duplicate: false, deduplicated: false,
      reason: null, event: copyFrozen(event), visible: rows.length, tick,
      expired: expiredNow, droppedOldest: dropped, expiresAtTick,
    });
  }

  function expire(tickArg) {
    if (disposed) return 0;
    const tick = validateTick(resolveTickArg(tickArg, lastTick ?? 0, { allowMissing: false }));
    const expired = expireRows(tick);
    pruneDedup(tick);
    return expired;
  }

  function list(tickArg) {
    if (disposed) return Object.freeze([]);
    if (tickArg !== undefined && tickArg !== null) {
      const tick = resolveTickArg(tickArg, lastTick ?? 0, { allowMissing: false });
      if (lastTick === null || tick >= lastTick) {
        validateTick(tick);
        expireRows(tick);
        pruneDedup(tick);
      }
    }
    return deepFreeze(rows.map((row) => copyFrozen(row.event)));
  }

  function stats() {
    return deepFreeze({
      version: LEARNING_VERSION,
      disposed,
      visible: disposed ? 0 : rows.length,
      maxVisible,
      maxDedupKeys,
      maxEventIds,
      dedupWindowTicks,
      expireTicks,
      staleExpireTicks,
      dedupKeys: dedupKeys.size,
      eventIds: eventIds.size,
      writes,
      lastTick,
      counters: Object.freeze({ ...counters }),
    });
  }

  function clear() {
    if (disposed) return null;
    const removed = rows.length;
    rows = [];
    dedupKeys.clear();
    eventIds.clear();
    lastTick = null;
    return deepFreeze({ cleared: true, removedRows: removed });
  }

  function dispose() {
    if (disposed) {
      return deepFreeze({ ok: true, disposed: true, alreadyDisposed: true, removedRows: 0 });
    }
    const removedRows = rows.length;
    rows = [];
    dedupKeys.clear();
    eventIds.clear();
    disposed = true;
    return deepFreeze({ ok: true, disposed: true, alreadyDisposed: false, removedRows });
  }

  return Object.freeze({
    version: LEARNING_VERSION,
    limits: Object.freeze({ maxVisible, maxDedupKeys, maxEventIds, dedupWindowTicks, expireTicks, staleExpireTicks }),
    push,
    expire,
    list,
    visible: list,
    getVisible: list,
    stats,
    getStats: stats,
    clear,
    dispose,
    isDisposed: () => disposed,
  });
}

/**
 * Build the bounded missing-evidence list for notifications: at most four
 * concrete items ordered by key, each `{ key, label, state, episodeCount }`
 * with closed UNOBSERVED/WEAK state and the real distinct episode count (a real
 * zero stays 0 episodes).
 */
export function buildMissingEvidenceItems(evidenceInput, options = {}) {
  const models = [];
  const pushModel = (raw) => {
    if (isPlainObject(raw) && typeof raw.key === 'string') models.push(raw);
    else if (Array.isArray(raw)) {
      for (const entry of raw) if (isPlainObject(entry) && typeof entry.key === 'string') models.push(entry);
    }
  };
  pushModel(evidenceInput);
  if (options && options.evidence !== undefined) pushModel(options.evidence);
  if (options && options.evidenceList !== undefined) {
    if (isPlainObject(options.evidenceList)) {
      for (const value of Object.values(options.evidenceList)) pushModel(value);
    } else pushModel(options.evidenceList);
  }
  if (models.length === 0 && options && typeof options.key === 'string') {
    models.push({
      key: options.key,
      state: EVIDENCE_STATES.NO_EVIDENCE,
      reason: options.reason ?? null,
      distinctEpisodes: options.episodeCount ?? 0,
    });
  }
  const byKey = new Map();
  for (const model of models) {
    const key = model.key;
    const definition = getParameter(key);
    if (definition === null || definition.stage !== 'M' || definition.initialLearningTarget !== true) continue;
    const keyOrder = V1_PARAMETER_KEYS.indexOf(key);
    const existing = byKey.get(key);
    if (existing && existing.keyOrder <= keyOrder) continue;
    const stateRaw = model.state ?? model.status ?? EVIDENCE_STATES.NO_EVIDENCE;
    const missingState = stateRaw === EVIDENCE_STATES.NO_EVIDENCE || stateRaw === EVIDENCE_STATES.EXCLUDED
      ? 'UNOBSERVED'
      : 'WEAK';
    const reason = typeof model.reason === 'string' && model.reason.length > 0
      ? model.reason
      : (Array.isArray(model.reasons) && typeof model.reasons[0] === 'string' && model.reasons[0].length > 0
        ? model.reasons[0]
        : stateRaw);
    const episodeCountRaw = model.distinctEpisodes ?? model.distinctEpisodeCount ?? 0;
    const episodeCount = isNonNegativeSafeInteger(episodeCountRaw) ? episodeCountRaw : 0;
    byKey.set(key, {
      key,
      keyOrder,
      label: reason.slice(0, LEARNING_LIMITS.reasonCodeUnits),
      state: missingState,
      episodeCount,
    });
  }
  const maxItems = readNonNegativeIntegerOption(
    options.maxItems, 'maxItems', 1, LEARNING_LIMITS.maxMissingItems, LEARNING_LIMITS.maxMissingItems,
  );
  const items = [...byKey.values()]
    .sort((left, right) => compareCodeUnits(left.key, right.key))
    .slice(0, maxItems)
    .map((entry) => Object.freeze({
      key: entry.key,
      label: entry.label,
      state: entry.state,
      episodeCount: entry.episodeCount,
    }));
  return Object.freeze(items);
}

/* -------------------------------------------------------------------------- */
/* Job request admission validation                                           */
/* -------------------------------------------------------------------------- */

const JOB_REQUEST_FIELDS = Object.freeze([
  'playerId', 'profileId', 'learningEpoch', 'baseVersionId', 'segmentId', 'sessionId',
  'worldEpoch', 'mode', 'eligible', 'order', 'key', 'baseValue', 'evidence', 'episodes', 'candidate',
]);
const JOB_REQUEST_FIELD_SET = new Set(JOB_REQUEST_FIELDS);

function cloneJsonSafe(value, options) {
  const {
    maxDepth = 24,
    maxEntries = 200000,
    maxString = LEARNING_LIMITS.maxPayloadBytes,
    reason = LEARNING_REASONS.INVALID_INPUT,
  } = options;
  let entries = 0;
  const stack = new Set();
  const visit = (current, depth) => {
    if (current === null || typeof current === 'boolean') return { ok: true, value: current };
    if (typeof current === 'string') {
      if (current.length > maxString) return { ok: false, reason: LEARNING_REASONS.PAYLOAD_TOO_LARGE, field: 'payload' };
      return { ok: true, value: current };
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return { ok: false, reason, field: 'payload' };
      return { ok: true, value: normalizeZero(current) };
    }
    if (typeof current !== 'object') return { ok: false, reason, field: 'payload' };
    if (stack.has(current)) return { ok: false, reason, field: 'payload' };
    if (depth > maxDepth) return { ok: false, reason, field: 'payload' };
    entries += 1;
    if (entries > maxEntries) return { ok: false, reason: LEARNING_REASONS.PAYLOAD_TOO_LARGE, field: 'payload' };
    stack.add(current);
    let out;
    if (Array.isArray(current)) {
      out = new Array(current.length);
      for (let index = 0; index < current.length; index += 1) {
        if (!(index in current)) return { ok: false, reason, field: 'payload' };
        const child = visit(current[index], depth + 1);
        if (!child.ok) return child;
        if (child.skip) return { ok: false, reason, field: 'payload' };
        out[index] = child.value;
      }
    } else {
      if (!isPlainObject(current)) return { ok: false, reason, field: 'payload' };
      if (Object.getOwnPropertySymbols(current).length > 0) return { ok: false, reason, field: 'payload' };
      out = {};
      for (const key of Object.keys(current)) {
        const entryValue = current[key];
        if (entryValue === undefined) continue;
        const child = visit(entryValue, depth + 1);
        if (!child.ok) return child;
        if (child.skip) continue;
        out[key] = child.value;
      }
    }
    stack.delete(current);
    return { ok: true, value: out };
  };
  const result = visit(value, 0);
  if (!result.ok) return result;
  return { ok: true, value: result.value };
}

function validateEpisodeRecord(episode, index) {
  if (!isPlainObject(episode)) return { ok: false, reason: LEARNING_REASONS.INVALID_EPISODES, field: `episodes[${index}]` };
  if (!isBoundedId(episode.opportunityId, LEARNING_LIMITS.idCodeUnits)) {
    return { ok: false, reason: LEARNING_REASONS.INVALID_EPISODES, field: `episodes[${index}].opportunityId` };
  }
  if (episode.occurrence !== undefined && !isNonNegativeSafeInteger(episode.occurrence)) {
    return { ok: false, reason: LEARNING_REASONS.INVALID_EPISODES, field: `episodes[${index}].occurrence` };
  }
  if (episode.observedTicks !== undefined && (!isFiniteNumber(episode.observedTicks) || episode.observedTicks < 0)) {
    return { ok: false, reason: LEARNING_REASONS.INVALID_EPISODES, field: `episodes[${index}].observedTicks` };
  }
  for (const field of ['ageSeconds', 'ageTicks']) {
    if (episode[field] !== undefined && (!isFiniteNumber(episode[field]) || episode[field] < 0)) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EPISODES, field: `episodes[${index}].${field}` };
    }
  }
  for (const field of ['observedAtTick', 'lastObservedTick']) {
    if (episode[field] !== undefined && !isNonNegativeSafeInteger(episode[field])) {
      return { ok: false, reason: LEARNING_REASONS.INVALID_EPISODES, field: `episodes[${index}].${field}` };
    }
  }
  return { ok: true };
}

/**
 * Validate and normalize one learning job request before queue/governor
 * admission. Rejects MANUAL/AUTO modes, ineligible segments, invalid identity
 * or epoch, unknown/R keys, invalid evidence/episodes/candidate, and payloads
 * over 4096 episodes or 1 MiB with closed reason codes (never truncates).
 */
export function validateLearningJobRequest(request, options = {}) {
  const limits = {
    maxPayloadEpisodes: options.limits?.maxPayloadEpisodes ?? options.maxPayloadEpisodes ?? LEARNING_LIMITS.maxPayloadEpisodes,
    maxPayloadBytes: options.limits?.maxPayloadBytes ?? options.maxPayloadBytes ?? LEARNING_LIMITS.maxPayloadBytes,
  };
  const reject = (code, detail, field = null, extras = {}) => deepFreeze({
    ok: false,
    code,
    reason: code,
    detail: typeof detail === 'string' ? detail.slice(0, LEARNING_LIMITS.detailCodeUnits) : null,
    field,
    payloadBytes: extras.payloadBytes ?? 0,
    episodeCount: extras.episodeCount ?? 0,
    jobKey: extras.jobKey ?? null,
    generationKey: extras.generationKey ?? null,
    request: null,
  });
  if (!isPlainObject(request)) return reject(LEARNING_REASONS.INVALID_REQUEST, 'Job request must be a plain object');
  const mode = request.mode;
  if (mode === 'MANUAL') return reject(LEARNING_REASONS.MANUAL_SEGMENT_NOT_LEARNABLE, 'MANUAL segments never learn');
  if (mode === 'AUTO') return reject(LEARNING_REASONS.AUTO_SEGMENT_NOT_LEARNABLE, 'AUTO segments never learn');
  if (mode !== 'LEARNING') return reject(LEARNING_REASONS.MODE_INVALID, 'Only LEARNING jobs are admissible', 'mode');
  if (request.eligible === false) return reject(LEARNING_REASONS.SEGMENT_INELIGIBLE, 'Segment is not learning eligible', 'eligible');
  if (request.eligible !== true) return reject(LEARNING_REASONS.IDENTITY_INVALID, 'eligible must be true', 'eligible');
  for (const name of Object.keys(request)) {
    if (!JOB_REQUEST_FIELD_SET.has(name)) return reject(LEARNING_REASONS.INVALID_REQUEST, `Unknown field ${name}`, name);
  }
  for (const field of ['playerId', 'profileId', 'baseVersionId', 'segmentId', 'sessionId']) {
    if (!isBoundedId(request[field])) return reject(LEARNING_REASONS.IDENTITY_INVALID, `${field} is invalid`, field);
  }
  for (const field of ['learningEpoch', 'worldEpoch']) {
    if (!isNonNegativeSafeInteger(request[field])) return reject(LEARNING_REASONS.EPOCH_INVALID, `${field} is invalid`, field);
  }
  if (!isNonNegativeSafeInteger(request.order)) {
    return reject(LEARNING_REASONS.IDENTITY_INVALID, 'order must be a non-negative safe integer', 'order');
  }
  const key = request.key;
  if (typeof key !== 'string') return reject(LEARNING_REASONS.PARAMETER_UNKNOWN, 'Parameter key must be a string', 'key');
  const definition = getParameter(key);
  if (definition === null) return reject(LEARNING_REASONS.PARAMETER_UNKNOWN, `Unknown parameter ${key}`, 'key');
  if (definition.stage !== 'M' || definition.initialLearningTarget !== true) {
    return reject(LEARNING_REASONS.PARAMETER_NOT_LEARNING_TARGET, `Parameter ${key} is not a V1 learning target`, 'key');
  }
  if (!isFiniteNumber(request.baseValue)) {
    return reject(LEARNING_REASONS.VALUE_NOT_FINITE, 'baseValue must be a finite number', 'baseValue');
  }
  if (request.baseValue < definition.min || request.baseValue > definition.max) {
    return reject(LEARNING_REASONS.VALUE_OUT_OF_RANGE, 'baseValue is outside the catalog range', 'baseValue');
  }
  if (!isPlainObject(request.evidence)) return reject(LEARNING_REASONS.INVALID_EVIDENCE, 'evidence must be a plain object', 'evidence');
  if (request.evidence.key !== key) return reject(LEARNING_REASONS.INVALID_EVIDENCE, 'evidence key does not match job key', 'evidence.key');
  if (typeof request.evidence.state !== 'string' || !Object.values(EVIDENCE_STATES).includes(request.evidence.state)) {
    return reject(LEARNING_REASONS.INVALID_EVIDENCE, 'evidence state is invalid', 'evidence.state');
  }
  if (request.evidence.effectiveEpisodeCount !== undefined
    && (!isFiniteNumber(request.evidence.effectiveEpisodeCount) || request.evidence.effectiveEpisodeCount < 0)) {
    return reject(LEARNING_REASONS.INVALID_EVIDENCE, 'evidence effectiveEpisodeCount is invalid', 'evidence.effectiveEpisodeCount');
  }
  const distinctCount = request.evidence.distinctEpisodes ?? request.evidence.distinctEpisodeCount;
  if (distinctCount !== undefined && !isNonNegativeSafeInteger(distinctCount)) {
    return reject(LEARNING_REASONS.INVALID_EVIDENCE, 'evidence distinct episode count is invalid', 'evidence.distinctEpisodes');
  }
  if (request.evidence.contexts !== undefined && !Array.isArray(request.evidence.contexts)) {
    return reject(LEARNING_REASONS.INVALID_EVIDENCE, 'evidence contexts must be an array', 'evidence.contexts');
  }
  if (!Array.isArray(request.episodes)) return reject(LEARNING_REASONS.INVALID_EPISODES, 'episodes must be an array', 'episodes');
  if (request.episodes.length > limits.maxPayloadEpisodes) {
    return reject(LEARNING_REASONS.PAYLOAD_TOO_LARGE, 'Too many episodes', 'episodes', { episodeCount: request.episodes.length });
  }
  for (let index = 0; index < request.episodes.length; index += 1) {
    if (!(index in request.episodes)) return reject(LEARNING_REASONS.INVALID_EPISODES, 'Sparse episodes array', `episodes[${index}]`);
    const valid = validateEpisodeRecord(request.episodes[index], index);
    if (!valid.ok) return reject(valid.reason, `Invalid episode at ${index}`, valid.field);
  }
  if (isPlainObject(request.candidate) && typeof request.candidate.key === 'string' && request.candidate.key !== key) {
    return reject(LEARNING_REASONS.CANDIDATE_KEY_MISMATCH, 'Candidate key does not match job key', 'candidate.key');
  }
  const candidateCheck = validateEstimatorCandidate(request.candidate);
  if (!candidateCheck.ok) {
    return reject(LEARNING_REASONS.INVALID_CANDIDATE, `Candidate validation failed: ${candidateCheck.reason}`, candidateCheck.field ?? 'candidate');
  }
  if (request.candidate.key !== key) {
    return reject(LEARNING_REASONS.CANDIDATE_KEY_MISMATCH, 'Candidate key does not match job key', 'candidate.key');
  }
  const evidenceClone = cloneJsonSafe(request.evidence, {
    reason: LEARNING_REASONS.INVALID_EVIDENCE,
    maxDepth: 16,
    maxEntries: 50000,
    maxString: LEARNING_LIMITS.maxPayloadBytes,
  });
  if (!evidenceClone.ok) {
    return reject(
      evidenceClone.reason === LEARNING_REASONS.PAYLOAD_TOO_LARGE ? LEARNING_REASONS.PAYLOAD_TOO_LARGE : LEARNING_REASONS.INVALID_EVIDENCE,
      'evidence could not be decoded',
      'evidence',
    );
  }
  const episodesClone = cloneJsonSafe(request.episodes, {
    reason: LEARNING_REASONS.INVALID_EPISODES,
    maxDepth: 8,
    maxEntries: 100000,
    maxString: LEARNING_LIMITS.maxPayloadBytes,
  });
  if (!episodesClone.ok) {
    return reject(
      episodesClone.reason === LEARNING_REASONS.PAYLOAD_TOO_LARGE ? LEARNING_REASONS.PAYLOAD_TOO_LARGE : LEARNING_REASONS.INVALID_EPISODES,
      'episodes could not be decoded',
      'episodes',
      { episodeCount: request.episodes.length },
    );
  }
  const candidateClone = cloneJsonSafe(request.candidate, {
    reason: LEARNING_REASONS.INVALID_CANDIDATE,
    maxDepth: 16,
    maxEntries: 50000,
    maxString: LEARNING_LIMITS.maxPayloadBytes,
  });
  if (!candidateClone.ok) {
    return reject(
      candidateClone.reason === LEARNING_REASONS.PAYLOAD_TOO_LARGE ? LEARNING_REASONS.PAYLOAD_TOO_LARGE : LEARNING_REASONS.INVALID_CANDIDATE,
      'candidate could not be decoded',
      'candidate',
    );
  }
  const normalized = {
    playerId: request.playerId,
    profileId: request.profileId,
    learningEpoch: request.learningEpoch,
    baseVersionId: request.baseVersionId,
    segmentId: request.segmentId,
    sessionId: request.sessionId,
    worldEpoch: request.worldEpoch,
    mode: 'LEARNING',
    eligible: true,
    order: request.order,
    key,
    baseValue: normalizeZero(request.baseValue),
    evidence: evidenceClone.value,
    episodes: episodesClone.value,
    candidate: candidateClone.value,
  };
  let serialized;
  try {
    serialized = JSON.stringify(normalized);
  } catch {
    return reject(LEARNING_REASONS.INVALID_REQUEST, 'Job request could not be serialized');
  }
  const payloadBytes = utf8ByteLength(serialized);
  if (payloadBytes > limits.maxPayloadBytes) {
    return reject(
      LEARNING_REASONS.PAYLOAD_TOO_LARGE,
      `Job payload ${payloadBytes} bytes exceeds ${limits.maxPayloadBytes}`,
      'payload',
      { payloadBytes, episodeCount: normalized.episodes.length },
    );
  }
  const generationKey = deriveGenerationKey(normalized);
  const jobKey = deriveJobKey(normalized);
  return deepFreeze({
    ok: true,
    code: null,
    reason: null,
    detail: null,
    field: null,
    payloadBytes,
    episodeCount: normalized.episodes.length,
    generationKey,
    jobKey,
    request: normalized,
  });
}

/* -------------------------------------------------------------------------- */
/* Worker task: one bounded synchronous estimator/blend slice                  */
/* -------------------------------------------------------------------------- */

function buildProposalFromBlend(request, candidate, evidence, update, tick, cost) {
  const contextsRaw = Array.isArray(evidence.contexts)
    ? evidence.contexts.filter((value) => typeof value === 'string' && value.length > 0)
    : [];
  const contexts = uniqueStrings(contextsRaw, LEARNING_LIMITS.maxContexts);
  const reasons = uniqueStrings([
    ...(typeof candidate.reason === 'string' ? [candidate.reason] : []),
    ...(Array.isArray(candidate.reasons) ? candidate.reasons : []),
    ...(typeof evidence.reason === 'string' ? [evidence.reason] : []),
    ...(Array.isArray(evidence.reasons) ? evidence.reasons : []),
  ]);
  const primaryReason = (typeof candidate.reason === 'string' && candidate.reason.length > 0)
    ? candidate.reason
    : (typeof evidence.reason === 'string' && evidence.reason.length > 0)
      ? evidence.reason
      : (reasons[0] ?? null);
  const sourceSegments = uniqueStrings(
    Array.isArray(evidence.sourceSegments) ? evidence.sourceSegments : [],
    LEARNING_LIMITS.maxSourceSegments,
  );
  const evidenceState = typeof evidence.state === 'string' ? evidence.state : null;
  const distinctEpisodes = isNonNegativeSafeInteger(evidence.distinctEpisodes)
    ? evidence.distinctEpisodes
    : (isNonNegativeSafeInteger(evidence.distinctEpisodeCount) ? evidence.distinctEpisodeCount : 0);
  const missingState = evidenceState === EVIDENCE_STATES.NO_EVIDENCE || evidenceState === EVIDENCE_STATES.EXCLUDED
    ? 'UNOBSERVED'
    : 'WEAK';
  const missingLabel = (primaryReason ?? evidenceState ?? 'INSUFFICIENT_EVIDENCE').slice(0, LEARNING_LIMITS.reasonCodeUnits);
  const missingItems = Object.freeze([Object.freeze({
    key: request.key,
    label: missingLabel,
    state: update.resolution === PROFILE_BLEND_STATES.HELD_UNOBSERVED ? 'UNOBSERVED' : missingState,
    episodeCount: distinctEpisodes,
  })]);
  const missingReasons = [...reasons];
  if (missingReasons.length === 0) {
    missingReasons.push(evidenceState ?? update.resolution);
  }
  const missingContexts = Object.freeze(
    uniqueStrings(missingReasons.map((reason) => `${request.key}:${reason}`), LEARNING_LIMITS.maxMissingContexts),
  );
  const candidateContradiction = candidate.contradiction ?? null;
  const proposal = {
    version: LEARNING_VERSION,
    schemaVersion: LEARNING_SCHEMA_VERSION,
    units: LEARNING_UNITS,
    tickHz: LEARNING_TICK_HZ,
    fixedDt: LEARNING_FIXED_DT,
    ok: true,
    status: 'PROPOSAL',
    key: request.key,
    unit: update.unit,
    generationKey: deriveGenerationKey(request),
    jobKey: deriveJobKey(request),
    segmentId: request.segmentId,
    order: request.order,
    baseValue: request.baseValue,
    candidateStatus: candidate.status,
    candidateReason: typeof candidate.reason === 'string' ? candidate.reason : null,
    candidateReasons: uniqueStrings(Array.isArray(candidate.reasons) ? candidate.reasons : []),
    candidateConfidenceState: update.confidenceState,
    candidateConfidenceLevel: candidate.confidenceLevel ?? 'NONE',
    candidateUncertainty: candidate.uncertainty ?? 'NONE',
    candidateContradictionSeverity: update.contradictionSeverity,
    candidateContradictionReason: candidateContradiction?.reason ?? null,
    candidateContradictionInterval: update.contradictionInterval,
    evidenceState,
    evidenceReason: typeof evidence.reason === 'string' ? evidence.reason : null,
    evidenceReasons: uniqueStrings(Array.isArray(evidence.reasons) ? evidence.reasons : []),
    evidenceContext: typeof evidence.context === 'string' ? evidence.context : null,
    evidenceEffectiveEpisodeCount: isFiniteNumber(evidence.effectiveEpisodeCount) ? evidence.effectiveEpisodeCount : 0,
    evidenceDistinctEpisodes: distinctEpisodes,
    evidenceExposureTicks: isFiniteNumber(evidence.exposureTicks) ? evidence.exposureTicks : 0,
    resolution: update.resolution,
    applicable: update.resolution === PROFILE_BLEND_STATES.APPLIED
      || update.resolution === PROFILE_BLEND_STATES.APPLIED_WITH_INTERVAL,
    changedAtBase: update.changed === true,
    estimate: update.estimate,
    learningWeight: update.learningWeight,
    newValueAtBase: update.newValue,
    clampedAtBase: update.clampedToBounds === true,
    quality: update.quality,
    effectiveEpisodeCount: update.effectiveEpisodeCount,
    distinctEpisodeCount: update.distinctEpisodeCount,
    recency: update.recency,
    contradictionSeverity: update.contradictionSeverity,
    contradictionInterval: update.contradictionInterval,
    confidenceState: update.confidenceState,
    confidenceLevel: candidate.confidenceLevel ?? 'NONE',
    uncertainty: candidate.uncertainty ?? 'NONE',
    episodeIds: update.episodeIds,
    sourceSegments,
    contexts: Object.freeze(contexts),
    reasons: Object.freeze(reasons),
    reason: primaryReason,
    missingItems,
    missingContexts,
    evidenceSummary: {
      key: request.key,
      state: evidenceState,
      reason: primaryReason,
      episodeCount: distinctEpisodes,
    },
    blend: {
      estimate: update.estimate,
      quality: update.quality,
      effectiveEpisodeCount: update.effectiveEpisodeCount,
      distinctEpisodeCount: update.distinctEpisodeCount,
      recency: update.recency,
      contradictionSeverity: update.contradictionSeverity,
      contradictionInterval: update.contradictionInterval,
      confidenceState: update.confidenceState,
      evidenceState,
      status: candidate.status,
      episodes: request.episodes,
    },
    update,
    cost: Object.freeze({ ...cost }),
    published: false,
    mutatesProfile: false,
    mutatesStore: false,
  };
  return deepFreeze(proposal);
}

/**
 * Execute one bounded synchronous worker slice. Decodes/validates the request
 * (unless internal `prevalidated` is set), re-validates the estimator candidate
 * against the V1 catalog, runs the blend formula to compute the unpublished
 * proposal and returns a frozen result. It never mutates the evidence ledger,
 * profile store, physics state or catalog.
 */
export function runLearningWorkerTask(requestInput, options = {}) {
  const tick = resolveTickArg(options.tick ?? options.nowTick, 0);
  const limits = {
    maxPayloadEpisodes: options.limits?.maxPayloadEpisodes ?? LEARNING_LIMITS.maxPayloadEpisodes,
    maxPayloadBytes: options.limits?.maxPayloadBytes ?? LEARNING_LIMITS.maxPayloadBytes,
  };
  let request;
  let payloadBytes = 0;
  let episodeCount = 0;
  if (options.prevalidated === true && isPlainObject(requestInput)) {
    request = requestInput;
    episodeCount = Array.isArray(request.episodes) ? request.episodes.length : 0;
    payloadBytes = isFiniteNumber(options.payloadBytes) ? options.payloadBytes : 0;
  } else {
    const validation = validateLearningJobRequest(requestInput, { limits });
    if (!validation.ok) {
      return deepFreeze({
        ok: false,
        status: 'FAILED',
        code: validation.code,
        reason: validation.code,
        detail: validation.detail,
        field: validation.field,
        proposal: null,
        published: false,
        mutatesProfile: false,
        mutatesStore: false,
        cost: Object.freeze({ episodesDecoded: validation.episodeCount, payloadBytes: validation.payloadBytes, candidateValidations: 0, blendCalls: 0 }),
      });
    }
    request = validation.request;
    payloadBytes = validation.payloadBytes;
    episodeCount = validation.episodeCount;
  }
  const baseCost = {
    episodesDecoded: episodeCount,
    payloadBytes,
    candidateValidations: 0,
    blendCalls: 0,
  };
  const fail = (code, detail) => deepFreeze({
    ok: false,
    status: 'FAILED',
    code,
    reason: code,
    detail: typeof detail === 'string' ? detail.slice(0, LEARNING_LIMITS.detailCodeUnits) : null,
    proposal: null,
    published: false,
    mutatesProfile: false,
    mutatesStore: false,
    cost: Object.freeze({ ...baseCost }),
  });
  if (!isBoundedId(deriveJobKey(request)) || !isBoundedId(deriveGenerationKey(request))) {
    return fail(LEARNING_REASONS.IDENTITY_INVALID, 'Derived job identity is invalid');
  }
  const candidateCheck = validateEstimatorCandidate(request.candidate);
  baseCost.candidateValidations += 1;
  if (!candidateCheck.ok) {
    return fail(LEARNING_REASONS.INVALID_CANDIDATE, `Candidate validation failed: ${candidateCheck.reason}`);
  }
  const definition = getParameter(request.key);
  if (definition === null || definition.stage !== 'M' || definition.initialLearningTarget !== true) {
    return fail(LEARNING_REASONS.PARAMETER_NOT_LEARNING_TARGET, 'Job key is not a V1 learning target');
  }
  let update;
  try {
    update = blendProfileUpdate({
      key: request.key,
      unit: request.candidate.unit,
      oldValue: request.baseValue,
      status: request.candidate.status,
      confidenceState: request.candidate.confidenceState ?? request.candidate.confidence,
      quality: request.candidate.quality,
      estimate: request.candidate.value,
      contradictionSeverity: request.candidate.contradiction?.severity ?? 'NONE',
      interval: request.candidate.contradiction?.interval ?? request.candidate.interval ?? null,
      effectiveEpisodeCount: request.evidence.effectiveEpisodeCount,
      distinctEpisodeCount: request.evidence.distinctEpisodes ?? request.evidence.distinctEpisodeCount,
      recency: undefined,
      episodes: request.episodes,
      evidence: request.evidence,
      candidate: request.candidate,
      evidenceState: request.evidence.state,
      tick,
      nowTick: tick,
    });
  } catch (error) {
    const reason = error instanceof ProfileValidationError ? error.reason : LEARNING_REASONS.WORKER_ERROR;
    return fail(reason, error?.message ?? 'Worker blend failed');
  }
  baseCost.blendCalls += 1;
  const proposal = buildProposalFromBlend(request, request.candidate, request.evidence, update, tick, baseCost);
  return deepFreeze({
    ok: true,
    status: 'PROPOSAL',
    code: null,
    reason: null,
    detail: null,
    tick,
    proposal,
    cost: proposal.cost,
    published: false,
    mutatesProfile: false,
    mutatesStore: false,
  });
}

/* -------------------------------------------------------------------------- */
/* Serial learning worker and bounded job queue                               */
/* -------------------------------------------------------------------------- */

const VALIDATION_REJECTION_CODES = new Set([
  LEARNING_REASONS.INVALID_CANDIDATE,
  LEARNING_REASONS.CANDIDATE_KEY_MISMATCH,
  LEARNING_REASONS.INVALID_EVIDENCE,
  LEARNING_REASONS.INVALID_EPISODES,
  LEARNING_REASONS.PARAMETER_UNKNOWN,
  LEARNING_REASONS.PARAMETER_NOT_LEARNING_TARGET,
  LEARNING_REASONS.PAYLOAD_TOO_LARGE,
  LEARNING_REASONS.QUEUE_FULL,
  LEARNING_REASONS.QUEUE_BYTES,
  LEARNING_REASONS.PROPOSAL_LIMIT,
  LEARNING_REASONS.ORDER_CONFLICT,
  LEARNING_REASONS.SEGMENT_DUPLICATE,
  LEARNING_REASONS.BASE_VALUE_MISMATCH,
  LEARNING_REASONS.COMPOSITION_REJECTED,
  LEARNING_REASONS.SEGMENT_INELIGIBLE,
  LEARNING_REASONS.SEGMENT_READS_MISSING,
  LEARNING_REASONS.SEGMENT_READS_INVALID,
  LEARNING_REASONS.SEGMENT_READS_TOO_LARGE,
  LEARNING_REASONS.BASE_NOT_FOUND,
]);

function normalizeWorkerContext(raw) {
  if (!isPlainObject(raw)) return null;
  for (const field of ['playerId', 'profileId', 'baseVersionId', 'sessionId']) {
    if (!isBoundedId(raw[field])) return null;
  }
  for (const field of ['learningEpoch', 'worldEpoch']) {
    if (!isNonNegativeSafeInteger(raw[field])) return null;
  }
  return Object.freeze({
    playerId: raw.playerId,
    profileId: raw.profileId,
    learningEpoch: raw.learningEpoch,
    baseVersionId: raw.baseVersionId,
    sessionId: raw.sessionId,
    worldEpoch: raw.worldEpoch,
  });
}

function readLimitsConfig(options) {
  const raw = options.limits === undefined ? {} : options.limits;
  if (!isPlainObject(raw)) throw new TypeError('limits must be a plain object');
  const pick = (name, fallback) => (options[name] !== undefined ? options[name] : (raw[name] !== undefined ? raw[name] : fallback));
  return Object.freeze({
    maxPending: readNonNegativeIntegerOption(pick('maxPending', LEARNING_LIMITS.maxPending), 'maxPending', 1, 64, LEARNING_LIMITS.maxPending),
    maxQueueBytes: readNonNegativeIntegerOption(pick('maxQueueBytes', LEARNING_LIMITS.maxQueueBytes), 'maxQueueBytes', 1, 1024 * 1024 * 1024, LEARNING_LIMITS.maxQueueBytes),
    maxProposalsPerEpoch: readNonNegativeIntegerOption(pick('maxProposalsPerEpoch', LEARNING_LIMITS.maxProposalsPerEpoch), 'maxProposalsPerEpoch', 1, 4096, LEARNING_LIMITS.maxProposalsPerEpoch),
    maxPayloadEpisodes: readNonNegativeIntegerOption(pick('maxPayloadEpisodes', LEARNING_LIMITS.maxPayloadEpisodes), 'maxPayloadEpisodes', 1, LEARNING_LIMITS.maxPayloadEpisodes, LEARNING_LIMITS.maxPayloadEpisodes),
    maxPayloadBytes: readNonNegativeIntegerOption(pick('maxPayloadBytes', LEARNING_LIMITS.maxPayloadBytes), 'maxPayloadBytes', 1, LEARNING_LIMITS.maxPayloadBytes, LEARNING_LIMITS.maxPayloadBytes),
    maxHistory: readNonNegativeIntegerOption(pick('maxHistory', LEARNING_LIMITS.maxHistory), 'maxHistory', 1, LEARNING_LIMITS.maxHistoryMax, LEARNING_LIMITS.maxHistory),
    maxExplanations: readNonNegativeIntegerOption(pick('maxExplanations', LEARNING_LIMITS.maxExplanations), 'maxExplanations', 1, LEARNING_LIMITS.maxHistoryMax, LEARNING_LIMITS.maxExplanations),
    maxMissingItems: LEARNING_LIMITS.maxMissingItems,
    maxMissingContexts: LEARNING_LIMITS.maxMissingContexts,
    maxReasons: LEARNING_LIMITS.maxReasons,
    maxContexts: LEARNING_LIMITS.maxContexts,
    maxSourceSegments: LEARNING_LIMITS.maxSourceSegments,
    idCodeUnits: LEARNING_LIMITS.idCodeUnits,
    reasonCodeUnits: LEARNING_LIMITS.reasonCodeUnits,
    detailCodeUnits: LEARNING_LIMITS.detailCodeUnits,
    notificationMaxVisible: LEARNING_LIMITS.notificationMaxVisible,
    notificationMaxDedupKeys: LEARNING_LIMITS.notificationMaxDedupKeys,
    notificationMaxEventIds: LEARNING_LIMITS.notificationMaxEventIds,
    notificationDedupWindowTicks: LEARNING_LIMITS.notificationDedupWindowTicks,
    notificationExpireTicks: LEARNING_LIMITS.notificationExpireTicks,
    notificationStaleExpireTicks: LEARNING_LIMITS.notificationStaleExpireTicks,
  });
}

/**
 * Create the serial learning worker: bounded queue admission, coalesced
 * microtask/stepping dispatch, governor handoff, epoch ledger recomposition,
 * immutable version creation through the injected profile store and bounded
 * outcomes/explanations/notifications. Options:
 * `{ store, engineVersion?, governor?, getContext?, context?, autoDispatch?,
 *    scheduleMicrotask?, limits?, initialTick?, notificationFeed?,
 *    notificationFeedOptions?, onVersionComposed? }`.
 * The optional `governor` port is `{ run(task), cancel?(jobKey, reason) }`;
 * `run` must invoke `task.run()` exactly once synchronously and return its
 * result. `dispose()` never disposes the governor.
 */
export function createLearningWorker(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createLearningWorker options must be a plain object');
  const store = options.store;
  if (!store || typeof store !== 'object'
    || typeof store.getVersion !== 'function'
    || typeof store.derive !== 'function'
    || typeof store.listVersions !== 'function') {
    throw new TypeError('store port with getVersion, derive and listVersions is required');
  }
  const engineVersion = options.engineVersion ?? store.engineVersion ?? null;
  if (!isBoundedId(engineVersion)) throw new TypeError('engineVersion is required');
  if (typeof store.engineVersion === 'string' && store.engineVersion !== engineVersion) {
    throw new TypeError('engineVersion does not match the store');
  }
  const limits = readLimitsConfig(options);
  const autoDispatch = readBooleanOption(options.autoDispatch, 'autoDispatch', true);
  const scheduleMicrotask = options.scheduleMicrotask ?? ((fn) => {
    if (typeof queueMicrotask === 'function') queueMicrotask(fn);
    else Promise.resolve().then(fn);
  });
  if (typeof scheduleMicrotask !== 'function') throw new TypeError('scheduleMicrotask must be a function');
  const governor = options.governor ?? null;
  if (governor !== null) {
    if (!isPlainObject(governor) || typeof governor.run !== 'function') {
      throw new TypeError('governor must be a plain object with a run(task) function');
    }
    if (governor.cancel !== undefined && typeof governor.cancel !== 'function') {
      throw new TypeError('governor.cancel must be a function when provided');
    }
  }
  let getContext = typeof options.getContext === 'function' ? options.getContext : null;
  if (options.getContext !== undefined && options.getContext !== null && typeof options.getContext !== 'function') {
    throw new TypeError('getContext must be a function when provided');
  }
  let internalContext = null;
  if (options.context !== undefined && options.context !== null) {
    internalContext = normalizeWorkerContext(options.context);
    if (internalContext === null) throw new TypeError('context is invalid');
  }
  let contextPinned = (options.context !== undefined && options.context !== null) || getContext !== null;
  const initialTick = readNonNegativeIntegerOption(
    options.initialTick !== undefined ? options.initialTick : options.tick,
    'initialTick', 0, null, 0,
  );
  const onVersionComposed = typeof options.onVersionComposed === 'function' ? options.onVersionComposed : null;
  if (options.onVersionComposed !== undefined && options.onVersionComposed !== null && typeof options.onVersionComposed !== 'function') {
    throw new TypeError('onVersionComposed must be a function when provided');
  }
  let notificationFeed = options.notificationFeed ?? null;
  if (notificationFeed !== null) {
    if (typeof notificationFeed !== 'object'
      || typeof notificationFeed.push !== 'function'
      || typeof notificationFeed.list !== 'function'
      || typeof notificationFeed.stats !== 'function'
      || typeof notificationFeed.expire !== 'function') {
      throw new TypeError('notificationFeed port is invalid');
    }
  } else {
    const feedOptions = options.notificationFeedOptions;
    if (feedOptions !== undefined && !isPlainObject(feedOptions)) {
      throw new TypeError('notificationFeedOptions must be a plain object');
    }
    notificationFeed = createNotificationFeed(feedOptions ?? {});
  }

  let disposed = false;
  let paused = false;
  let pauseReason = null;
  let lastTick = initialTick;
  let ticketSequence = 0;
  let eventSequence = 42;
  let dispatchScheduled = false;
  let activeJobKey = null;
  const jobs = new Map();
  const terminalJobOrder = [];
  let pending = [];
  let queuedBytes = 0;
  const outcomes = [];
  const explanations = [];
  const generations = new Map();
  const generationOrder = [];
  const cancelledGenerations = new Map();
  const seenSegments = new Map();
  const seenSegmentOrder = [];
  const counters = emptyLearningCounters();
  const cost = emptyLearningCost();
  const timings = emptyLearningTimings();
  let contextChangeCount = 0;

  function normalizeContext(raw) {
    return normalizeWorkerContext(raw);
  }

  function currentContext() {
    if (getContext !== null) {
      try {
        const raw = getContext();
        if (raw !== null && raw !== undefined) {
          const normalized = normalizeContext(raw);
          if (normalized !== null) return normalized;
        }
      } catch {
        // Fall through to the internal context below.
      }
    }
    return internalContext;
  }

  function setContext(nextContext) {
    const normalized = normalizeContext(nextContext);
    if (normalized === null) {
      return deepFreeze({
        ok: false,
        status: 'REJECTED',
        code: LEARNING_REASONS.IDENTITY_INVALID,
        reason: LEARNING_REASONS.IDENTITY_INVALID,
        detail: 'context must contain playerId, profileId, baseVersionId, sessionId, learningEpoch and worldEpoch',
      });
    }
    internalContext = normalized;
    contextPinned = true;
    contextChangeCount += 1;
    return deepFreeze({ ok: true, status: 'UPDATED', context: copyFrozen(normalized), changes: contextChangeCount });
  }

  function getVisibleNotifications(tickArg) {
    if (tickArg !== undefined && tickArg !== null) {
      try {
        return notificationFeed.list(resolveTickArg(tickArg, lastTick));
      } catch {
        return notificationFeed.list();
      }
    }
    return notificationFeed.list();
  }

  function emitNotification(input, tick) {
    if (disposed) return null;
    eventSequence += 1;
    const eventId = input.eventId ?? deriveNotificationEventId({
      generationKey: input.generationKey,
      jobKey: input.jobKey,
      state: input.state,
      tick,
      sequence: eventSequence,
    });
    const created = createNotificationEvent({
      ...input,
      eventId,
      tick,
    });
    if (!created.ok) return null;
    let pushed;
    try {
      pushed = notificationFeed.push(created.event, tick);
    } catch {
      return null;
    }
    if (!pushed.ok) return null;
    return pushed.accepted || pushed.duplicate || pushed.deduplicated ? created.event : null;
  }

  function mapRejectionOutcome(status, code, detail) {
    if (status === PIPELINE_STATUSES.STALE_JOB) {
      return {
        status,
        explanationStatus: EXPLANATION_STATUSES.ERROR,
        notificationState: NOTIFICATION_STATES.INVALIDATED,
        code,
        detail,
        stale: true,
      };
    }
    const explanationStatus = VALIDATION_REJECTION_CODES.has(code) || code === LEARNING_REASONS.STORE_REJECTED
      ? EXPLANATION_STATUSES.REJECTED
      : EXPLANATION_STATUSES.ERROR;
    return {
      status: status ?? PIPELINE_STATUSES.FAILED,
      explanationStatus,
      notificationState: explanationStatus === EXPLANATION_STATUSES.REJECTED
        ? NOTIFICATION_STATES.REJECTED
        : NOTIFICATION_STATES.ERROR,
      code,
      detail,
    };
  }

  function recordOutcomeInternal(draft) {
    const status = draft.status;
    if (typeof status !== 'string' || !PIPELINE_STATUS_SET.has(status)) {
      throw new Error(`invalid pipeline status ${status}`);
    }
    const reasonTokenRaw = draft.code ?? draft.reason ?? null;
    const reasonToken = typeof reasonTokenRaw === 'string' && DOMAIN_REASON_SET.has(reasonTokenRaw)
      ? reasonTokenRaw
      : (status === PIPELINE_STATUSES.NO_CHANGE || status === PIPELINE_STATUSES.INSUFFICIENT_EVIDENCE
        ? (draft.reason && DOMAIN_REASON_SET.has(draft.reason) ? draft.reason : null)
        : null);
    const detail = typeof draft.detail === 'string'
      ? draft.detail.slice(0, LEARNING_LIMITS.detailCodeUnits)
      : null;
    const changes = Array.isArray(draft.changes) ? draft.changes : [];
    const missingContexts = Array.isArray(draft.missingContexts)
      ? uniqueStrings(draft.missingContexts, LEARNING_LIMITS.maxMissingContexts)
      : [];
    let missingItems = Array.isArray(draft.missingItems) ? draft.missingItems : [];
    const normalizedMissing = normalizeMissingItems(missingItems);
    missingItems = normalizedMissing ?? [];
    const versionId = isBoundedId(draft.versionId) ? draft.versionId : null;
    let explanation = null;
    let notification = null;
    const skipFeedback = status === PIPELINE_STATUSES.SKIPPED_MANUAL
      || status === PIPELINE_STATUSES.SKIPPED_INELIGIBLE
      || status === PIPELINE_STATUSES.SKIPPED_INCOMPLETE
      || status === PIPELINE_STATUSES.DEDUPLICATED;

    if (!skipFeedback) {
      let explanationStatus = draft.explanationStatus ?? null;
      let explanationReason = draft.reason ?? draft.code ?? null;
      let noChangeReason = draft.noChangeReason ?? null;
      let detailForExplanation = detail;
      if (status === PIPELINE_STATUSES.COMPOSED || status === PIPELINE_STATUSES.RECOMPOSED) {
        explanationStatus = EXPLANATION_STATUSES.CHANGED;
        explanationReason = null;
        detailForExplanation = null;
        noChangeReason = null;
      } else if (status === PIPELINE_STATUSES.NO_CHANGE) {
        explanationStatus = EXPLANATION_STATUSES.NO_CHANGE;
        explanationReason = null;
      } else if (status === PIPELINE_STATUSES.INSUFFICIENT_EVIDENCE) {
        explanationStatus = EXPLANATION_STATUSES.INSUFFICIENT_EVIDENCE;
        if (explanationReason === null || !DOMAIN_REASON_SET.has(explanationReason)) {
          explanationReason = LEARNING_REASONS.INSUFFICIENT_EVIDENCE;
        }
        noChangeReason = null;
      } else if (status === PIPELINE_STATUSES.STALE_JOB) {
        explanationStatus = EXPLANATION_STATUSES.ERROR;
        explanationReason = reasonToken ?? LEARNING_REASONS.STALE_JOB;
        noChangeReason = null;
      } else if (status === PIPELINE_STATUSES.FAILED) {
        if (explanationStatus === null) explanationStatus = EXPLANATION_STATUSES.ERROR;
        if (explanationReason === null || !DOMAIN_REASON_SET.has(explanationReason)) {
          explanationReason = LEARNING_REASONS.WORKER_ERROR;
        }
        noChangeReason = null;
      }
      if (explanationStatus === null) explanationStatus = EXPLANATION_STATUSES.ERROR;
      const explanationInput = {
        sessionId: draft.sessionId,
        worldEpoch: draft.worldEpoch,
        tick: draft.tick,
        segmentId: draft.segmentId,
        jobKey: draft.jobKey,
        generationKey: draft.generationKey,
        profileId: draft.profileId,
        learningEpoch: draft.learningEpoch,
        mode: draft.mode ?? 'LEARNING',
        order: draft.order,
        status: explanationStatus,
        pipelineStatus: status,
        versionId: status === PIPELINE_STATUSES.COMPOSED || status === PIPELINE_STATUSES.RECOMPOSED ? versionId : null,
        changes: status === PIPELINE_STATUSES.COMPOSED || status === PIPELINE_STATUSES.RECOMPOSED ? changes : [],
        noChangeReason,
        missingContexts,
        reason: explanationStatus === EXPLANATION_STATUSES.CHANGED ? null : explanationReason,
        detail: detailForExplanation,
        duplicate: draft.duplicate === true,
        stale: draft.stale === true,
      };
      const built = createLearningExplanation(explanationInput);
      if (built.ok) {
        explanation = built;
      } else {
        const fallbackReason = explanationStatus === EXPLANATION_STATUSES.REJECTED || explanationStatus === EXPLANATION_STATUSES.ERROR
          ? LEARNING_REASONS.INVALID_EXPLANATION
          : (DOMAIN_REASON_SET.has(reasonToken ?? '') ? reasonToken : LEARNING_REASONS.INSUFFICIENT_EVIDENCE);
        explanation = createLearningExplanation({
          ...explanationInput,
          status: explanationStatus === EXPLANATION_STATUSES.CHANGED ? EXPLANATION_STATUSES.ERROR : explanationStatus,
          versionId: null,
          changes: [],
          noChangeReason: null,
          missingContexts: explanationStatus === EXPLANATION_STATUSES.NO_CHANGE
            || explanationStatus === EXPLANATION_STATUSES.INSUFFICIENT_EVIDENCE
            ? (missingContexts.length > 0 ? missingContexts : [`${draft.key ?? 'unknown'}:${fallbackReason}`])
            : missingContexts,
          reason: explanationStatus === EXPLANATION_STATUSES.NO_CHANGE ? null : fallbackReason,
          detail: built.detail ?? detailForExplanation,
        });
      }
      if (explanation && explanation.ok) {
        const notificationStateRaw = draft.notificationState ?? (
          status === PIPELINE_STATUSES.COMPOSED || status === PIPELINE_STATUSES.RECOMPOSED
            ? NOTIFICATION_STATES.RESULT
            : status === PIPELINE_STATUSES.NO_CHANGE
              ? NOTIFICATION_STATES.NO_CHANGE
              : status === PIPELINE_STATUSES.INSUFFICIENT_EVIDENCE
                ? NOTIFICATION_STATES.INSUFFICIENT_EVIDENCE
                : status === PIPELINE_STATUSES.STALE_JOB
                  ? NOTIFICATION_STATES.STALE
                  : explanationStatus === EXPLANATION_STATUSES.REJECTED
                    ? NOTIFICATION_STATES.REJECTED
                    : NOTIFICATION_STATES.ERROR
        );
        const notificationCode = status === PIPELINE_STATUSES.NO_CHANGE || status === PIPELINE_STATUSES.INSUFFICIENT_EVIDENCE
          ? null
          : (reasonToken ?? explanation.reason ?? null);
        let eventMissingItems = [];
        if (notificationStateRaw === NOTIFICATION_STATES.INSUFFICIENT_EVIDENCE) {
          eventMissingItems = missingItems.length > 0
            ? missingItems
            : buildMissingEvidenceItems({
              key: draft.key,
              state: draft.evidenceState,
              reason: explanation.reason ?? LEARNING_REASONS.INSUFFICIENT_EVIDENCE,
              distinctEpisodes: draft.evidenceDistinctEpisodes ?? 0,
            });
        }
        notification = emitNotification({
          state: notificationStateRaw,
          sessionId: draft.sessionId,
          worldEpoch: draft.worldEpoch,
          segmentId: draft.segmentId,
          jobKey: draft.jobKey,
          generationKey: draft.generationKey,
          profileId: draft.profileId,
          learningEpoch: draft.learningEpoch,
          mode: draft.mode ?? 'LEARNING',
          key: draft.key,
          order: draft.order,
          code: notificationCode,
          reason: notificationCode,
          detail: draft.notificationDetail ?? detail,
          missingItems: eventMissingItems,
          candidateVersionId: status === PIPELINE_STATUSES.COMPOSED || status === PIPELINE_STATUSES.RECOMPOSED
            ? versionId
            : (draft.candidateVersionId ?? null),
          published: false,
          versionId: null,
        }, draft.tick);
      }
    }

    const outcome = deepFreeze({
      version: LEARNING_VERSION,
      schemaVersion: LEARNING_SCHEMA_VERSION,
      units: LEARNING_UNITS,
      tickHz: LEARNING_TICK_HZ,
      fixedDt: LEARNING_FIXED_DT,
      ok: status === PIPELINE_STATUSES.COMPOSED
        || status === PIPELINE_STATUSES.RECOMPOSED
        || status === PIPELINE_STATUSES.NO_CHANGE
        || status === PIPELINE_STATUSES.DEDUPLICATED,
      accepted: status === PIPELINE_STATUSES.COMPOSED
        || status === PIPELINE_STATUSES.RECOMPOSED
        || status === PIPELINE_STATUSES.NO_CHANGE
        || status === PIPELINE_STATUSES.DEDUPLICATED,
      status,
      pipelineStatus: status,
      code: reasonToken,
      reason: reasonToken,
      detail,
      jobCreated: draft.jobCreated === true,
      versionCreated: draft.versionCreated === true,
      versionId,
      existingVersionId: isBoundedId(draft.existingVersionId) ? draft.existingVersionId : null,
      duplicate: draft.duplicate === true,
      replay: draft.replay === true,
      stale: draft.stale === true,
      staleKind: draft.staleKind ?? null,
      backpressure: draft.backpressure === true,
      cancelled: draft.cancelled === true,
      published: false,
      playerId: draft.playerId,
      profileId: draft.profileId,
      learningEpoch: draft.learningEpoch,
      baseVersionId: draft.baseVersionId,
      sessionId: draft.sessionId,
      worldEpoch: draft.worldEpoch,
      mode: draft.mode ?? 'LEARNING',
      segmentId: draft.segmentId,
      order: draft.order,
      key: draft.key,
      jobKey: draft.jobKey,
      generationKey: draft.generationKey,
      ticket: draft.ticket ?? null,
      tick: draft.tick,
      queuedAtTick: draft.queuedAtTick ?? null,
      startedAtTick: draft.startedAtTick ?? null,
      finishedAtTick: draft.finishedAtTick ?? draft.tick,
      jobState: draft.jobState ?? null,
      state: draft.jobState ?? null,
      changes: deepFreeze(changes.map((change) => copyFrozen(change))),
      contexts: Object.freeze(uniqueStrings(Array.isArray(draft.contexts) ? draft.contexts : [], LEARNING_LIMITS.maxContexts)),
      noChangeReason: draft.noChangeReason ?? null,
      missingContexts: Object.freeze([...missingContexts]),
      missingItems: deepFreeze(missingItems.map((item) => ({ ...item }))),
      effectiveEpisodeCount: isFiniteNumber(draft.effectiveEpisodeCount) ? draft.effectiveEpisodeCount : null,
      quality: isFiniteNumber(draft.quality) ? draft.quality : null,
      uncertainty: typeof draft.uncertainty === 'string' ? draft.uncertainty : null,
      confidenceState: typeof draft.confidenceState === 'string' ? draft.confidenceState : null,
      candidateStatus: typeof draft.candidateStatus === 'string' ? draft.candidateStatus : null,
      evidenceState: typeof draft.evidenceState === 'string' ? draft.evidenceState : null,
      resolution: typeof draft.resolution === 'string' ? draft.resolution : null,
      reasonCodes: Object.freeze(uniqueStrings(draft.reasonCodes ?? [], LEARNING_LIMITS.maxReasons)),
      publication: draft.publication ? copyFrozen(draft.publication) : null,
      versionSummary: draft.versionSummary ? copyFrozen(draft.versionSummary) : null,
      cost: deepFreeze({
        payloadBytes: draft.cost?.payloadBytes ?? 0,
        episodesDecoded: draft.cost?.episodesDecoded ?? 0,
        workerBlendCalls: draft.cost?.workerBlendCalls ?? 0,
        compositionBlendCalls: draft.cost?.compositionBlendCalls ?? 0,
        storeDeriveCalls: draft.cost?.storeDeriveCalls ?? 0,
      }),
      timings: draft.timings ? Object.freeze({ ...draft.timings }) : null,
      explanation,
      notification,
      explanationSignature: explanation && explanation.ok ? explanation.signature : null,
    });
    outcomes.push(outcome);
    while (outcomes.length > limits.maxHistory) {
      outcomes.shift();
      counters.outcomesDropped += 1;
    }
    if (explanation && explanation.ok) {
      explanations.push(explanation);
      while (explanations.length > limits.maxExplanations) {
        explanations.shift();
        counters.explanationsDropped += 1;
      }
    }
    counters.outcomesRecorded += 1;
    return { outcome, explanation, notification };
  }

  function startTiming(job, tick) {
    if (job.startedAtTick === null) job.startedAtTick = tick;
    job.finishedAtTick = tick;
  }

  function completeTiming(job, tick) {
    if (job.timingRecorded) return job.timing;
    if (job.startedAtTick === null) job.startedAtTick = tick;
    job.finishedAtTick = tick;
    const queuedAtTick = job.queuedAtTick;
    const startedAtTick = job.startedAtTick;
    const finishedAtTick = job.finishedAtTick;
    const queueWaitTicks = Math.max(0, startedAtTick - queuedAtTick);
    const serviceTicks = Math.max(0, finishedAtTick - startedAtTick);
    const endToEndTicks = Math.max(0, finishedAtTick - queuedAtTick);
    const timing = {
      queuedAtTick,
      startedAtTick,
      finishedAtTick,
      queueWaitTicks,
      governorServiceTicks: serviceTicks,
      endToEndTicks,
    };
    job.timing = Object.freeze(timing);
    job.timingRecorded = true;
    timings.samples += 1;
    timings.queueWaitTicksTotal += queueWaitTicks;
    timings.queueWaitTicksMax = Math.max(timings.queueWaitTicksMax, queueWaitTicks);
    timings.queueWaitTicksLast = queueWaitTicks;
    timings.governorServiceTicksTotal += serviceTicks;
    timings.governorServiceTicksMax = Math.max(timings.governorServiceTicksMax, serviceTicks);
    timings.governorServiceTicksLast = serviceTicks;
    timings.endToEndTicksTotal += endToEndTicks;
    timings.endToEndTicksMax = Math.max(timings.endToEndTicksMax, endToEndTicks);
    timings.endToEndTicksLast = endToEndTicks;
    timings.last = Object.freeze({ jobKey: job.jobKey, ...timing });
    return timing;
  }

  function copyJob(job) {
    if (!job) return null;
    return deepFreeze({
      version: LEARNING_VERSION,
      jobKey: job.jobKey,
      generationKey: job.generationKey,
      ticket: job.ticket,
      order: job.order,
      segmentId: job.segmentId,
      playerId: job.playerId,
      profileId: job.profileId,
      learningEpoch: job.learningEpoch,
      baseVersionId: job.baseVersionId,
      sessionId: job.sessionId,
      worldEpoch: job.worldEpoch,
      mode: job.mode,
      key: job.key,
      baseValue: job.baseValue,
      queuedAtTick: job.queuedAtTick,
      payloadBytes: job.payloadBytes,
      episodeCount: job.episodeCount,
      state: job.state,
      stateReason: job.stateReason ?? null,
      startedAtTick: job.startedAtTick,
      finishedAtTick: job.finishedAtTick,
      timings: job.timing ?? null,
      outcome: job.outcome ?? null,
    });
  }

  function pctSortJobKeys(keys) {
    return [...keys].sort((leftKey, rightKey) => {
      const left = jobs.get(leftKey);
      const right = jobs.get(rightKey);
      if (!left || !right) return compareCodeUnits(leftKey, rightKey);
      if (left.order !== right.order) return left.order - right.order;
      return left.ticket - right.ticket;
    });
  }

  function removeFromPending(jobKey) {
    const index = pending.indexOf(jobKey);
    if (index === -1) return false;
    pending.splice(index, 1);
    const job = jobs.get(jobKey);
    if (job) queuedBytes = Math.max(0, queuedBytes - job.payloadBytes);
    return true;
  }

  function releaseOrder(generation, order) {
    if (!generation) return;
    generation.orders.delete(order);
  }

  function trimGenerationOrder() {
    while (generationOrder.length > LEARNING_LIMITS.maxGenerations) {
      let removeIndex = -1;
      for (let index = 0; index < generationOrder.length; index += 1) {
        const key = generationOrder[index];
        const generation = generations.get(key);
        if (!generation) {
          removeIndex = index;
          break;
        }
        const hasActive = [...jobs.values()].some((job) => job.generationKey === key
          && (job.state === JOB_STATES.QUEUED || job.state === JOB_STATES.RUNNING));
        if (!hasActive && generation.status !== 'ACTIVE') {
          removeIndex = index;
          break;
        }
      }
      if (removeIndex === -1) break;
      const [key] = generationOrder.splice(removeIndex, 1);
      generations.delete(key);
    }
  }

  function ensureGeneration(identity, tick) {
    const key = identity.generationKey;
    let generation = generations.get(key);
    if (!generation) {
      generation = {
        generationKey: key,
        playerId: identity.playerId,
        profileId: identity.profileId,
        learningEpoch: identity.learningEpoch,
        baseVersionId: identity.baseVersionId,
        createdAtTick: tick,
        baseValues: new Map(),
        orders: new Map(),
        segments: new Map(),
        proposalsByOrder: new Map(),
        submittedCount: 0,
        composedCount: 0,
        lastVersionId: null,
        lastOutcomeStatus: null,
        status: 'ACTIVE',
      };
      generations.set(key, generation);
      generationOrder.push(key);
      trimGenerationOrder();
    }
    return generation;
  }

  function markGenerationCancelled(generationKey, reason, tick) {
    cancelledGenerations.set(generationKey, Object.freeze({
      generationKey,
      reason,
      tick,
    }));
    while (cancelledGenerations.size > LEARNING_LIMITS.maxGenerations) {
      const oldest = cancelledGenerations.keys().next().value;
      cancelledGenerations.delete(oldest);
    }
  }

  function addSeenSegment(profileId, segmentId, info) {
    const key = `${profileId}\u0000${segmentId}`;
    if (!seenSegments.has(key)) seenSegmentOrder.push(key);
    seenSegments.set(key, info);
    while (seenSegmentOrder.length > LEARNING_LIMITS.maxSeenSegments) {
      const oldest = seenSegmentOrder.shift();
      seenSegments.delete(oldest);
    }
  }

  function checkStaleJob(jobOrRequest) {
    const ctx = currentContext();
    const profileId = jobOrRequest.profileId;
    const playerId = jobOrRequest.playerId;
    const learningEpoch = jobOrRequest.learningEpoch;
    const baseVersionId = jobOrRequest.baseVersionId;
    const sessionId = jobOrRequest.sessionId;
    const worldEpoch = jobOrRequest.worldEpoch;
    if (ctx !== null) {
      if (ctx.profileId !== profileId) {
        return Object.freeze({
          code: LEARNING_REASONS.STALE_PROFILE,
          staleKind: 'PROFILE',
          late: false,
          detail: `Expected profile ${ctx.profileId}, got ${profileId}`,
        });
      }
      if (ctx.playerId !== playerId) {
        return Object.freeze({
          code: LEARNING_REASONS.STALE_PLAYER,
          staleKind: 'PLAYER',
          late: false,
          detail: `Expected player ${ctx.playerId}, got ${playerId}`,
        });
      }
      if (ctx.learningEpoch !== learningEpoch) {
        return Object.freeze({
          code: LEARNING_REASONS.STALE_EPOCH,
          staleKind: 'EPOCH',
          late: false,
          detail: `Expected learning epoch ${ctx.learningEpoch}, got ${learningEpoch}`,
        });
      }
      if (ctx.baseVersionId !== baseVersionId) {
        return Object.freeze({
          code: LEARNING_REASONS.STALE_BASE,
          staleKind: 'BASE',
          late: false,
          detail: `Expected base version ${ctx.baseVersionId}, got ${baseVersionId}`,
        });
      }
      if (ctx.sessionId !== sessionId) {
        return Object.freeze({
          code: LEARNING_REASONS.STALE_SESSION,
          staleKind: 'SESSION',
          late: false,
          detail: `Expected session ${ctx.sessionId}, got ${sessionId}`,
        });
      }
      if (ctx.worldEpoch !== worldEpoch) {
        return Object.freeze({
          code: LEARNING_REASONS.STALE_WORLD,
          staleKind: 'WORLD',
          late: false,
          detail: `Expected world epoch ${ctx.worldEpoch}, got ${worldEpoch}`,
        });
      }
    }
    const generationKey = deriveGenerationKey({ profileId, learningEpoch, baseVersionId });
    const cancelled = generationKey !== null ? cancelledGenerations.get(generationKey) : undefined;
    if (cancelled) {
      return Object.freeze({
        code: LEARNING_REASONS.LATE_RESULT,
        staleKind: 'GENERATION',
        late: true,
        detail: `Generation ${generationKey} was cancelled (${cancelled.reason})`,
      });
    }
    return null;
  }

  function rejectSubmission(status, code, detail, extras = {}) {
    return deepFreeze({
      ok: false,
      status,
      accepted: false,
      queued: false,
      duplicate: false,
      jobCreated: false,
      versionCreated: false,
      code,
      reason: code,
      detail: typeof detail === 'string' ? detail.slice(0, LEARNING_LIMITS.detailCodeUnits) : null,
      ...extras,
    });
  }

  function recordStaleSubmission(request, stale, tick) {
    counters.stale += 1;
    const draft = {
      status: PIPELINE_STATUSES.STALE_JOB,
      code: stale.code,
      detail: stale.detail,
      jobCreated: false,
      versionCreated: false,
      versionId: null,
      existingVersionId: null,
      duplicate: false,
      replay: false,
      stale: true,
      staleKind: stale.staleKind,
      cancelled: false,
      playerId: request.playerId,
      profileId: request.profileId,
      learningEpoch: request.learningEpoch,
      baseVersionId: request.baseVersionId,
      sessionId: request.sessionId,
      worldEpoch: request.worldEpoch,
      mode: request.mode,
      segmentId: request.segmentId,
      order: request.order,
      key: request.key,
      jobKey: deriveJobKey(request),
      generationKey: deriveGenerationKey(request),
      ticket: null,
      tick,
      queuedAtTick: null,
      startedAtTick: null,
      finishedAtTick: tick,
      jobState: null,
      explanationStatus: EXPLANATION_STATUSES.ERROR,
      notificationState: stale.late ? NOTIFICATION_STATES.STALE : NOTIFICATION_STATES.INVALIDATED,
      cost: { payloadBytes: 0, episodesDecoded: 0, workerBlendCalls: 0, compositionBlendCalls: 0, storeDeriveCalls: 0 },
      timings: null,
    };
    return recordOutcomeInternal(draft).outcome;
  }

  function submit(requestInput, options = {}) {
    if (disposed) {
      return rejectSubmission('REJECTED', LEARNING_REASONS.DISPOSED, 'Worker is disposed');
    }
    const tick = resolveTickArg(options, lastTick);
    if (tick > lastTick) lastTick = tick;
    const validation = validateLearningJobRequest(requestInput, { limits });
    if (!validation.ok) {
      counters.submitted += 1;
      counters.rejected += 1;
      if (validation.code === LEARNING_REASONS.PAYLOAD_TOO_LARGE) counters.payloadRejected += 1;
      if (validation.code === LEARNING_REASONS.SEGMENT_DUPLICATE) counters.duplicateSegments += 1;
      if (validation.code === LEARNING_REASONS.ORDER_CONFLICT) counters.orderConflicts += 1;
      if (validation.code === LEARNING_REASONS.BASE_VALUE_MISMATCH) counters.baseValueMismatches += 1;
      if (validation.code === LEARNING_REASONS.PROPOSAL_LIMIT) counters.proposalLimit += 1;
      return rejectSubmission('REJECTED', validation.code, validation.detail, {
        field: validation.field,
        payloadBytes: validation.payloadBytes,
        episodeCount: validation.episodeCount,
        outcome: null,
      });
    }
    const request = validation.request;
    const generationKey = validation.generationKey;
    const jobKey = validation.jobKey;
    counters.submitted += 1;
    if (!isBoundedId(generationKey) || !isBoundedId(jobKey)) {
      counters.rejected += 1;
      return rejectSubmission('REJECTED', LEARNING_REASONS.IDENTITY_INVALID, 'Derived job identity is invalid');
    }
    if (!contextPinned) {
      // Standalone auto-generation mode: a job from another generation
      // invalidates older queued/active jobs and becomes the current context.
      if (internalContext !== null) {
        const oldGenerationKey = deriveGenerationKey(internalContext);
        if (oldGenerationKey !== generationKey) {
          cancelGeneration({
            profileId: internalContext.profileId,
            playerId: internalContext.playerId,
            learningEpoch: internalContext.learningEpoch,
            baseVersionId: internalContext.baseVersionId,
            reason: LEARNING_REASONS.CANCELLED_BY_PROFILE_CHANGE,
          }, { tick });
        }
      }
      internalContext = normalizeWorkerContext({
        playerId: request.playerId,
        profileId: request.profileId,
        learningEpoch: request.learningEpoch,
        baseVersionId: request.baseVersionId,
        sessionId: request.sessionId,
        worldEpoch: request.worldEpoch,
      });
      const cancelled = cancelledGenerations.get(generationKey);
      if (cancelled) {
        counters.rejected += 1;
        const staleInfo = {
          code: LEARNING_REASONS.LATE_RESULT,
          staleKind: 'GENERATION',
          late: true,
          detail: `Generation ${generationKey} was cancelled (${cancelled.reason})`,
        };
        const outcome = recordStaleSubmission(request, staleInfo, tick);
        return rejectSubmission('REJECTED', staleInfo.code, staleInfo.detail, { jobKey, generationKey, outcome });
      }
    } else {
      const stale = checkStaleJob(request);
      if (stale !== null) {
        counters.rejected += 1;
        const outcome = recordStaleSubmission(request, stale, tick);
        return rejectSubmission('REJECTED', stale.code, stale.detail, {
          jobKey,
          generationKey,
          outcome,
        });
      }
    }
    const existingVersion = typeof store.getInterventionVersion === 'function'
      ? store.getInterventionVersion(request.profileId, request.segmentId)
      : null;
    if (existingVersion) {
      counters.rejected += 1;
      counters.duplicateSegments += 1;
      return rejectSubmission('REJECTED', LEARNING_REASONS.SEGMENT_DUPLICATE, 'Segment already produced a version', {
        duplicate: true,
        existingVersionId: existingVersion.versionId,
        pipelineStatus: PIPELINE_STATUSES.DEDUPLICATED,
        jobKey,
        generationKey,
      });
    }
    const seenKey = `${request.profileId}\u0000${request.segmentId}`;
    if (seenSegments.has(seenKey)) {
      counters.rejected += 1;
      counters.duplicateSegments += 1;
      const existing = seenSegments.get(seenKey);
      return rejectSubmission('REJECTED', LEARNING_REASONS.SEGMENT_DUPLICATE, 'Segment already submitted', {
        duplicate: true,
        existingJobKey: existing.jobKey ?? null,
        jobKey,
        generationKey,
      });
    }
    const existingGeneration = generations.get(generationKey);
    if (existingGeneration && existingGeneration.status === 'CANCELLED') {
      counters.rejected += 1;
      counters.stale += 1;
      const staleInfo = {
        code: LEARNING_REASONS.LATE_RESULT,
        staleKind: 'GENERATION',
        late: true,
        detail: `Generation ${generationKey} is cancelled`,
      };
      const outcome = recordStaleSubmission(request, staleInfo, tick);
      return rejectSubmission('REJECTED', staleInfo.code, staleInfo.detail, { jobKey, generationKey, outcome });
    }
    if (existingGeneration && existingGeneration.orders.has(request.order)) {
      counters.rejected += 1;
      counters.orderConflicts += 1;
      return rejectSubmission('REJECTED', LEARNING_REASONS.ORDER_CONFLICT, 'Order is already used in this generation', {
        jobKey,
        generationKey,
        order: request.order,
      });
    }
    if (existingGeneration && existingGeneration.baseValues.has(request.key)
      && !Object.is(existingGeneration.baseValues.get(request.key), request.baseValue)) {
      counters.rejected += 1;
      counters.baseValueMismatches += 1;
      return rejectSubmission('REJECTED', LEARNING_REASONS.BASE_VALUE_MISMATCH, 'baseValue differs from the generation base', {
        jobKey,
        generationKey,
        key: request.key,
      });
    }
    let baseVersion;
    try {
      baseVersion = store.getVersion(request.baseVersionId);
    } catch (error) {
      return rejectSubmission('REJECTED', LEARNING_REASONS.STORE_REJECTED, safeDetail(error));
    }
    if (!baseVersion) {
      counters.rejected += 1;
      return rejectSubmission('REJECTED', LEARNING_REASONS.BASE_NOT_FOUND, 'Base profile version was not found', {
        jobKey,
        generationKey,
        baseVersionId: request.baseVersionId,
      });
    }
    if (baseVersion.profileId !== request.profileId) {
      counters.rejected += 1;
      return rejectSubmission('REJECTED', LEARNING_REASONS.STALE_PROFILE, 'Base version belongs to another profile', {
        jobKey,
        generationKey,
      });
    }
    if (baseVersion.engineVersion !== engineVersion) {
      counters.rejected += 1;
      return rejectSubmission('REJECTED', LEARNING_REASONS.STALE_BASE, 'Base version engine does not match', {
        jobKey,
        generationKey,
      });
    }
    if (!baseVersion.parameters || !Object.is(baseVersion.parameters[request.key], request.baseValue)) {
      counters.rejected += 1;
      counters.baseValueMismatches += 1;
      return rejectSubmission('REJECTED', LEARNING_REASONS.BASE_VALUE_MISMATCH, 'baseValue does not match the base version parameter', {
        jobKey,
        generationKey,
        key: request.key,
      });
    }
    if (existingGeneration && existingGeneration.submittedCount >= limits.maxProposalsPerEpoch) {
      counters.backpressure += 1;
      counters.proposalLimit += 1;
      counters.rejected += 1;
      return rejectSubmission('BACKPRESSURE', LEARNING_REASONS.PROPOSAL_LIMIT, 'Proposal limit for epoch reached', {
        backpressure: true,
        jobKey,
        generationKey,
        limit: limits.maxProposalsPerEpoch,
      });
    }
    if (pending.length >= limits.maxPending) {
      counters.backpressure += 1;
      counters.queueFull += 1;
      counters.rejected += 1;
      return rejectSubmission('BACKPRESSURE', LEARNING_REASONS.QUEUE_FULL, 'Queue pending limit reached', {
        backpressure: true,
        jobKey,
        generationKey,
        pending: pending.length,
        limit: limits.maxPending,
      });
    }
    if (queuedBytes + validation.payloadBytes > limits.maxQueueBytes) {
      counters.backpressure += 1;
      counters.queueBytes += 1;
      counters.rejected += 1;
      return rejectSubmission('BACKPRESSURE', LEARNING_REASONS.QUEUE_BYTES, 'Queue byte limit reached', {
        backpressure: true,
        jobKey,
        generationKey,
        queuedBytes,
        payloadBytes: validation.payloadBytes,
        limit: limits.maxQueueBytes,
      });
    }
    const generation = ensureGeneration({
      generationKey,
      playerId: request.playerId,
      profileId: request.profileId,
      learningEpoch: request.learningEpoch,
      baseVersionId: request.baseVersionId,
    }, tick);
    try { notificationFeed.expire(tick); } catch { /* feed keeps prior state */ }
    ticketSequence += 1;
    const ticket = ticketSequence;
    const job = {
      jobKey,
      generationKey,
      ticket,
      order: request.order,
      segmentId: request.segmentId,
      playerId: request.playerId,
      profileId: request.profileId,
      learningEpoch: request.learningEpoch,
      baseVersionId: request.baseVersionId,
      sessionId: request.sessionId,
      worldEpoch: request.worldEpoch,
      mode: request.mode,
      key: request.key,
      baseValue: request.baseValue,
      payloadBytes: validation.payloadBytes,
      episodeCount: validation.episodeCount,
      queuedAtTick: tick,
      state: JOB_STATES.QUEUED,
      stateReason: null,
      startedAtTick: null,
      finishedAtTick: null,
      timing: null,
      timingRecorded: false,
      outcome: null,
      request,
    };
    generation.baseValues.set(request.key, request.baseValue);
    generation.orders.set(request.order, jobKey);
    generation.segments.set(request.segmentId, jobKey);
    generation.submittedCount += 1;
    addSeenSegment(request.profileId, request.segmentId, {
      jobKey,
      generationKey,
      order: request.order,
      tick,
    });
    jobs.set(jobKey, job);
    pending.push(jobKey);
    queuedBytes += validation.payloadBytes;
    counters.queued += 1;
    cost.payloadBytesQueuedTotal += validation.payloadBytes;
    if (autoDispatch && !paused && !disposed) scheduleDispatch();
    return deepFreeze({
      ok: true,
      status: 'QUEUED',
      accepted: true,
      queued: true,
      duplicate: false,
      jobCreated: true,
      versionCreated: false,
      ticket,
      jobKey,
      generationKey,
      order: request.order,
      segmentId: request.segmentId,
      profileId: request.profileId,
      learningEpoch: request.learningEpoch,
      baseVersionId: request.baseVersionId,
      key: request.key,
      tick,
      queuedAtTick: tick,
      payloadBytes: validation.payloadBytes,
      episodeCount: validation.episodeCount,
      state: JOB_STATES.QUEUED,
      pending: pending.length,
      pendingCount: pending.length,
      queuedBytes,
      job: copyJob(job),
      outcome: null,
    });
  }

  function scheduleDispatch() {
    if (!autoDispatch || dispatchScheduled || paused || disposed) return;
    dispatchScheduled = true;
    scheduleMicrotask(() => {
      dispatchScheduled = false;
      if (disposed || paused) return;
      counters.microtaskDispatches += 1;
      drainInternal(lastTick, Number.POSITIVE_INFINITY);
    });
  }

  function failOutcomeDraft(job, code, detail, tick, extra = {}) {
    const timing = completeTiming(job, tick);
    const base = {
      status: PIPELINE_STATUSES.FAILED,
      code,
      detail,
      jobCreated: true,
      versionCreated: false,
      versionId: null,
      existingVersionId: null,
      duplicate: false,
      replay: false,
      stale: false,
      staleKind: null,
      backpressure: false,
      cancelled: false,
      playerId: job.playerId,
      profileId: job.profileId,
      learningEpoch: job.learningEpoch,
      baseVersionId: job.baseVersionId,
      sessionId: job.sessionId,
      worldEpoch: job.worldEpoch,
      mode: job.mode,
      segmentId: job.segmentId,
      order: job.order,
      key: job.key,
      jobKey: job.jobKey,
      generationKey: job.generationKey,
      ticket: job.ticket,
      tick,
      queuedAtTick: job.queuedAtTick,
      startedAtTick: job.startedAtTick,
      finishedAtTick: tick,
      jobState: JOB_STATES.FAILED,
      explanationStatus: VALIDATION_REJECTION_CODES.has(code)
        ? EXPLANATION_STATUSES.REJECTED
        : EXPLANATION_STATUSES.ERROR,
      notificationState: VALIDATION_REJECTION_CODES.has(code)
        ? NOTIFICATION_STATES.REJECTED
        : NOTIFICATION_STATES.ERROR,
      ...extra,
      cost: {
        payloadBytes: job.payloadBytes,
        episodesDecoded: job.episodeCount,
        workerBlendCalls: serviceCost.workerBlendCalls,
        compositionBlendCalls: serviceCost.compositionBlendCalls,
        storeDeriveCalls: serviceCost.storeDeriveCalls,
      },
      timings: timing,
    };
    return base;
  }

  function finalizeJobOutcome(job, draft, tick) {
    if (!job.timingRecorded) completeTiming(job, tick);
    const normalizedState = draft.jobState ?? JOB_STATES.FAILED;
    job.state = normalizedState;
    job.stateReason = draft.code ?? draft.reason ?? null;
    job.finishedAtTick = tick;
    const outcomeDraft = {
      ...draft,
      playerId: draft.playerId ?? job.playerId,
      profileId: draft.profileId ?? job.profileId,
      learningEpoch: draft.learningEpoch ?? job.learningEpoch,
      baseVersionId: draft.baseVersionId ?? job.baseVersionId,
      sessionId: draft.sessionId ?? job.sessionId,
      worldEpoch: draft.worldEpoch ?? job.worldEpoch,
      mode: job.mode,
      segmentId: draft.segmentId ?? job.segmentId,
      order: draft.order ?? job.order,
      key: draft.key ?? job.key,
      jobKey: job.jobKey,
      generationKey: job.generationKey,
      ticket: job.ticket,
      tick,
      queuedAtTick: job.queuedAtTick,
      startedAtTick: job.startedAtTick,
      finishedAtTick: tick,
      jobState: normalizedState,
      timings: job.timing,
    };
    const recorded = recordOutcomeInternal(outcomeDraft);
    job.outcome = recorded.outcome;
    if (!terminalJobOrder.includes(job.jobKey)) terminalJobOrder.push(job.jobKey);
    while (terminalJobOrder.length > limits.maxHistory) {
      const oldKey = terminalJobOrder.shift();
      if (oldKey !== activeJobKey) {
        jobs.delete(oldKey);
        counters.jobsPruned += 1;
      }
    }
    if (normalizedState === JOB_STATES.COMPLETED) counters.completed += 1;
    else if (normalizedState === JOB_STATES.CANCELLED) counters.cancelled += 1;
    else if (normalizedState === JOB_STATES.STALE) counters.stale += 1;
    else if (normalizedState === JOB_STATES.FAILED) counters.failed += 1;
    return recorded.outcome;
  }

  function cancelJobInternal(job, tick, {
    jobState = JOB_STATES.CANCELLED,
    status = PIPELINE_STATUSES.FAILED,
    code = LEARNING_REASONS.CANCELLED,
    detail = 'Job cancelled',
    notificationState = NOTIFICATION_STATES.CANCELLED,
    explanationStatus = EXPLANATION_STATUSES.ERROR,
    stale = false,
    staleKind = null,
    reason = code,
    releaseOrderFlag = true,
  } = {}) {
    if (!job || JOB_TERMINAL_STATE_SET.has(job.state)) return job ? job.outcome : null;
    if (pending.includes(job.jobKey)) removeFromPending(job.jobKey);
    if (activeJobKey === job.jobKey) {
      if (governor && typeof governor.cancel === 'function') {
        try { governor.cancel(job.jobKey, reason); } catch { /* cancellation is best-effort */ }
      }
      activeJobKey = null;
    }
    if (releaseOrderFlag) {
      const generation = generations.get(job.generationKey);
      if (generation) {
        releaseOrder(generation, job.order);
        if (generation.proposalsByOrder.has(job.order)) generation.proposalsByOrder.delete(job.order);
      }
    }
    if (job.startedAtTick === null) job.startedAtTick = tick;
    const timing = completeTiming(job, tick);
    const draft = {
      status,
      code,
      reason,
      detail,
      jobCreated: true,
      versionCreated: false,
      versionId: null,
      existingVersionId: null,
      duplicate: false,
      replay: false,
      stale,
      staleKind,
      backpressure: false,
      cancelled: jobState === JOB_STATES.CANCELLED,
      jobState,
      explanationStatus,
      notificationState,
      tick,
      queuedAtTick: job.queuedAtTick,
      startedAtTick: job.startedAtTick,
      finishedAtTick: tick,
      cost: {
        payloadBytes: job.payloadBytes,
        episodesDecoded: 0,
        workerBlendCalls: 0,
        compositionBlendCalls: 0,
        storeDeriveCalls: 0,
      },
      timings: timing,
    };
    return finalizeJobOutcome(job, draft, tick);
  }

  // Cost buckets for the currently executing job slice (reset per job).
  let serviceCost = { workerBlendCalls: 0, compositionBlendCalls: 0, storeDeriveCalls: 0 };

  function recomposeGeneration(generation, job, tick) {
    const parentBase = store.getVersion(generation.baseVersionId);
    if (!parentBase) {
      return {
        kind: 'failure',
        code: LEARNING_REASONS.BASE_NOT_FOUND,
        detail: 'Generation base version was not found',
        explanationStatus: EXPLANATION_STATUSES.ERROR,
      };
    }
    let versions;
    try {
      versions = store.listVersions(generation.profileId);
    } catch (error) {
      return {
        kind: 'failure',
        code: LEARNING_REASONS.STORE_REJECTED,
        detail: safeDetail(error),
        explanationStatus: EXPLANATION_STATUSES.ERROR,
      };
    }
    if (!Array.isArray(versions) || versions.length === 0) {
      return {
        kind: 'failure',
        code: LEARNING_REASONS.BASE_NOT_FOUND,
        detail: 'Profile has no stored versions',
        explanationStatus: EXPLANATION_STATUSES.ERROR,
      };
    }
    const parent = versions[versions.length - 1];
    if (parent.profileId !== generation.profileId) {
      return {
        kind: 'failure',
        code: LEARNING_REASONS.STALE_PROFILE,
        detail: 'Store head belongs to another profile',
        explanationStatus: EXPLANATION_STATUSES.ERROR,
      };
    }
    if (parent.engineVersion !== engineVersion) {
      return {
        kind: 'failure',
        code: LEARNING_REASONS.STALE_BASE,
        detail: 'Store head engine version does not match',
        explanationStatus: EXPLANATION_STATUSES.ERROR,
      };
    }
    if (parent.versionId !== generation.baseVersionId && parent.versionId !== generation.lastVersionId) {
      return {
        kind: 'stale',
        staleKind: 'BASE',
        code: LEARNING_REASONS.STALE_BASE,
        detail: `Store head ${parent.versionId} is not generation base ${generation.baseVersionId}`,
      };
    }
    const orderedEntries = [...generation.proposalsByOrder.values()]
      .sort((left, right) => left.order - right.order);
    const keyState = new Map();
    for (const entry of orderedEntries) {
      const proposal = entry.proposal;
      if (!proposal || proposal.ok !== true) {
        return {
          kind: 'compositionRejected',
          entry,
          code: LEARNING_REASONS.COMPOSITION_REJECTED,
          detail: `Proposal for order ${entry.order} is invalid`,
        };
      }
      const definition = getParameter(proposal.key);
      if (definition === null || definition.stage !== 'M' || definition.initialLearningTarget !== true) {
        return {
          kind: 'compositionRejected',
          entry,
          code: LEARNING_REASONS.COMPOSITION_REJECTED,
          detail: 'Proposal key is not a V1 learning target',
        };
      }
      if (proposal.estimate !== null && proposal.estimate !== undefined) {
        if (!isFiniteNumber(proposal.estimate)
          || proposal.estimate < definition.min || proposal.estimate > definition.max) {
          return {
            kind: 'compositionRejected',
            entry,
            code: LEARNING_REASONS.COMPOSITION_REJECTED,
            detail: 'Proposal estimate is outside the catalog range',
          };
        }
      }
      const state = keyState.get(proposal.key) ?? {
        baseValue: parentBase.parameters[proposal.key],
        currentValue: parentBase.parameters[proposal.key],
        history: [],
        finalUpdate: null,
        finalEntry: null,
        heldUpdate: null,
        heldEntry: null,
      };
      let update;
      try {
        update = blendProfileUpdate({
          key: proposal.key,
          unit: proposal.unit,
          oldValue: state.currentValue,
          estimate: proposal.blend.estimate,
          quality: proposal.blend.quality,
          effectiveEpisodeCount: proposal.blend.effectiveEpisodeCount,
          distinctEpisodeCount: proposal.blend.distinctEpisodeCount,
          recency: proposal.blend.recency,
          contradictionSeverity: proposal.blend.contradictionSeverity,
          contradictionInterval: proposal.blend.contradictionInterval,
          confidenceState: proposal.blend.confidenceState,
          evidenceState: proposal.blend.evidenceState,
          status: proposal.blend.status,
          episodes: proposal.blend.episodes,
          episodeIds: proposal.episodeIds,
          previousUpdates: state.history,
          sequence: state.history.length + 1,
        });
      } catch (error) {
        return {
          kind: 'compositionRejected',
          entry,
          code: LEARNING_REASONS.COMPOSITION_REJECTED,
          detail: error?.message ?? 'Composition blend failed',
        };
      }
      serviceCost.compositionBlendCalls += 1;
      cost.compositionBlendCalls += 1;
      if ((update.resolution === PROFILE_BLEND_STATES.APPLIED
          || update.resolution === PROFILE_BLEND_STATES.APPLIED_WITH_INTERVAL)
        && Math.abs(update.learningWeight - proposal.learningWeight) > 1e-12) {
        return {
          kind: 'compositionRejected',
          entry,
          code: LEARNING_REASONS.COMPOSITION_REJECTED,
          detail: 'Worker learning weight does not match serial blend weight',
        };
      }
      const applied = update.resolution === PROFILE_BLEND_STATES.APPLIED
        || update.resolution === PROFILE_BLEND_STATES.APPLIED_WITH_INTERVAL;
      if (applied) {
        state.currentValue = update.newValue;
        state.history = update.history;
        state.finalUpdate = update;
        state.finalEntry = entry;
      } else {
        state.heldUpdate = update;
        state.heldEntry = entry;
      }
      keyState.set(proposal.key, state);
    }
    const changesDelta = [];
    const explanationChanges = [];
    const keyOrder = new Map(V1_PARAMETER_KEYS.map((key, index) => [key, index]));
    const sortedKeys = [...keyState.keys()].sort((leftKey, rightKey) => (keyOrder.get(leftKey) ?? 0) - (keyOrder.get(rightKey) ?? 0));
    for (const key of sortedKeys) {
      const state = keyState.get(key);
      const parentValue = parent.parameters[key];
      const finalValue = state.currentValue;
      if (Object.is(parentValue, finalValue)) continue;
      const definition = getParameter(key);
      if (definition === null || !isFiniteNumber(finalValue)
        || finalValue < definition.min || finalValue > definition.max) {
        return {
          kind: 'compositionRejected',
          entry: state.finalEntry,
          code: LEARNING_REASONS.COMPOSITION_REJECTED,
          detail: `Composed value for ${key} is outside the catalog range`,
        };
      }
      const finalProposal = state.finalEntry.proposal;
      if (!Array.isArray(finalProposal.contexts) || finalProposal.contexts.length === 0) {
        return {
          kind: 'compositionRejected',
          entry: state.finalEntry,
          code: LEARNING_REASONS.COMPOSITION_REJECTED,
          detail: `Change for ${key} lacks a real evidence context`,
        };
      }
      const evidenceUpdate = state.finalUpdate;
      if (!evidenceUpdate || !(isFiniteNumber(evidenceUpdate.effectiveEpisodeCount) && evidenceUpdate.effectiveEpisodeCount > 0)) {
        return {
          kind: 'compositionRejected',
          entry: state.finalEntry,
          code: LEARNING_REASONS.COMPOSITION_REJECTED,
          detail: `Change for ${key} lacks effective evidence`,
        };
      }
      const reason = 'LEARNING';
      const segmentId = finalProposal.segmentId;
      const interventionId = finalProposal.jobKey;
      const evidence = {
        key,
        unit: definition.unit,
        sequence: state.history.length,
        oldValue: evidenceUpdate.oldValue,
        estimate: evidenceUpdate.estimate,
        newValue: evidenceUpdate.newValue,
        learningWeight: evidenceUpdate.learningWeight,
        quality: evidenceUpdate.quality,
        saturation: evidenceUpdate.saturation,
        recency: evidenceUpdate.recency,
        contradictionFactor: evidenceUpdate.contradictionFactor,
        effectiveEpisodeCount: evidenceUpdate.effectiveEpisodeCount,
        distinctEpisodeCount: evidenceUpdate.distinctEpisodeCount,
        evidenceState: evidenceUpdate.evidenceState,
        confidenceState: evidenceUpdate.confidenceState,
        contradictionSeverity: evidenceUpdate.contradictionSeverity,
        contradictionInterval: evidenceUpdate.contradictionInterval,
        resolution: evidenceUpdate.resolution,
        changed: evidenceUpdate.changed,
        clampedToBounds: evidenceUpdate.clampedToBounds,
        episodeIds: evidenceUpdate.episodeIds,
        minAgeSeconds: evidenceUpdate.minAgeSeconds,
        maxAgeSeconds: evidenceUpdate.maxAgeSeconds,
        behaviour: evidenceUpdate.behaviour,
        history: state.history,
      };
      changesDelta.push({
        key,
        unit: definition.unit,
        oldValue: parentValue,
        newValue: finalValue,
        origin: 'LEARNED',
        reason,
        segmentId,
        interventionId,
        evidence,
      });
      const confidenceRaw = evidenceUpdate.confidenceState ?? PROFILE_CONFIDENCE_STATES.OBSERVED;
      const explanationConfidence = confidenceRaw === PROFILE_CONFIDENCE_STATES.ZERO && finalValue !== 0
        ? PROFILE_CONFIDENCE_STATES.OBSERVED
        : confidenceRaw;
      explanationChanges.push({
        key,
        unit: definition.unit,
        previousValue: parentValue,
        nextValue: finalValue,
        evidenceCount: evidenceUpdate.effectiveEpisodeCount,
        contexts: finalProposal.contexts,
        quality: evidenceUpdate.quality,
        uncertainty: finalProposal.uncertainty ?? 'NONE',
        confidence: explanationConfidence,
        confidenceLevel: finalProposal.candidateConfidenceLevel ?? 'NONE',
        sourceSegments: finalProposal.sourceSegments,
        reason,
      });
    }
    if (changesDelta.length === 0) {
      return { kind: 'noChange', keyState };
    }
    let profileVersionPreview;
    try {
      profileVersionPreview = `${parent.versionId}:compose-preview`.slice(0, LEARNING_LIMITS.idCodeUnits - 8);
    } catch {
      profileVersionPreview = 'compose-preview';
    }
    const delta = {
      baseVersionId: parent.versionId,
      profileId: parent.profileId,
      schemaVersion: parent.schemaVersion,
      catalogVersion: parent.catalogVersion,
      engineVersion: parent.engineVersion,
      units: parent.units,
      validator: {
        contract: PROFILE_LEARNING_VALIDATOR_DEFAULT.contract,
        version: PROFILE_LEARNING_VALIDATOR_DEFAULT.version,
      },
      segmentId: job.segmentId,
      interventionId: job.jobKey,
      reason: 'LEARNING',
      origin: 'LEARNED',
      changes: changesDelta,
    };
    let gate;
    try {
      gate = validateProfileDelta(delta, {
        engineVersion,
        expectedEngineVersion: engineVersion,
        schemaVersion: parent.schemaVersion,
        catalogVersion: parent.catalogVersion,
        units: parent.units,
        parent,
        expectedBaseVersionId: parent.versionId,
        profileId: parent.profileId,
        expectedProfileId: parent.profileId,
        profileVersionId: profileVersionPreview,
      });
    } catch (error) {
      return {
        kind: 'compositionRejected',
        entry: jobEntry(generation, job),
        code: LEARNING_REASONS.COMPOSITION_REJECTED,
        detail: error?.message ?? 'Profile delta validation failed',
      };
    }
    if (!gate || gate.ok !== true) {
      const nested = gate && Array.isArray(gate.nestedReasons) ? gate.nestedReasons : [];
      return {
        kind: 'compositionRejected',
        entry: jobEntry(generation, job),
        code: LEARNING_REASONS.COMPOSITION_REJECTED,
        detail: `Composition rejected: ${nested.join(',') || (gate && gate.code) || 'validation failed'}`,
      };
    }
    let derived;
    try {
      serviceCost.storeDeriveCalls += 1;
      cost.storeDeriveCalls += 1;
      derived = store.derive(delta);
    } catch (error) {
      return {
        kind: 'storeRejected',
        entry: jobEntry(generation, job),
        code: LEARNING_REASONS.STORE_REJECTED,
        detail: safeDetail(error),
      };
    }
    if (!derived || derived.ok !== true) {
      return {
        kind: 'storeRejected',
        entry: jobEntry(generation, job),
        code: (derived && typeof derived.code === 'string' && DOMAIN_REASON_SET.has(derived.code))
          ? derived.code
          : LEARNING_REASONS.STORE_REJECTED,
        detail: derived && typeof derived.code === 'string' ? derived.code : 'Profile store rejected composition',
      };
    }
    if (derived.deduplicated) {
      return {
        kind: 'deduplicated',
        versionId: derived.versionId,
      };
    }
    const version = derived.version;
    generation.lastVersionId = version.versionId;
    generation.composedCount += 1;
    const status = generation.composedCount === 1
      ? PIPELINE_STATUSES.COMPOSED
      : PIPELINE_STATUSES.RECOMPOSED;
    if (status === PIPELINE_STATUSES.RECOMPOSED) counters.recompositions += 1;
    counters.versionsCreated += 1;
    cost.versionsCreated += 1;
    cost.jobsComposed += 1;
    return {
      kind: 'version',
      status,
      version,
      parent,
      explanationChanges,
      deltaChanges: changesDelta,
      orderedEntries,
      keyState,
    };
  }

  function jobEntry(generation, job) {
    return generation.proposalsByOrder.get(job.order) ?? null;
  }

  function profileOutcomeDraft(job, draft, tick) {
    return {
      ...draft,
      playerId: job.playerId,
      profileId: job.profileId,
      learningEpoch: job.learningEpoch,
      baseVersionId: job.baseVersionId,
      sessionId: job.sessionId,
      worldEpoch: job.worldEpoch,
      mode: job.mode,
      segmentId: job.segmentId,
      order: job.order,
      key: job.key,
      jobKey: job.jobKey,
      generationKey: job.generationKey,
      ticket: job.ticket,
      tick,
      queuedAtTick: job.queuedAtTick,
      startedAtTick: job.startedAtTick,
      finishedAtTick: tick,
    };
  }

  function classifyNoChange(proposal) {
    if (proposal.resolution === PROFILE_BLEND_STATES.HELD_UNOBSERVED
      || proposal.resolution === PROFILE_BLEND_STATES.HELD_WEAK) {
      const reason = (typeof proposal.candidateReason === 'string' && DOMAIN_REASON_SET.has(proposal.candidateReason))
        ? proposal.candidateReason
        : (typeof proposal.evidenceReason === 'string' && DOMAIN_REASON_SET.has(proposal.evidenceReason))
          ? proposal.evidenceReason
          : (proposal.reason && DOMAIN_REASON_SET.has(proposal.reason) ? proposal.reason : LEARNING_REASONS.INSUFFICIENT_EVIDENCE);
      const missing = Array.isArray(proposal.missingContexts) && proposal.missingContexts.length > 0
        ? proposal.missingContexts
        : [`${proposal.key}:${reason}`];
      return {
        status: PIPELINE_STATUSES.INSUFFICIENT_EVIDENCE,
        explanationStatus: EXPLANATION_STATUSES.INSUFFICIENT_EVIDENCE,
        notificationState: NOTIFICATION_STATES.INSUFFICIENT_EVIDENCE,
        reason,
        missingContexts: missing,
        missingItems: proposal.missingItems ?? [],
        noChangeReason: null,
      };
    }
    if (proposal.resolution === PROFILE_BLEND_STATES.APPLIED
      || proposal.resolution === PROFILE_BLEND_STATES.APPLIED_WITH_INTERVAL) {
      return {
        status: PIPELINE_STATUSES.NO_CHANGE,
        explanationStatus: EXPLANATION_STATUSES.NO_CHANGE,
        notificationState: NOTIFICATION_STATES.NO_CHANGE,
        reason: null,
        missingContexts: [],
        missingItems: [],
        noChangeReason: EXPLANATION_NO_CHANGE_REASONS.UNCHANGED_ESTIMATE,
      };
    }
    const missing = Array.isArray(proposal.missingContexts) && proposal.missingContexts.length > 0
      ? proposal.missingContexts
      : [`${proposal.key}:WEAK_EVIDENCE`];
    return {
      status: PIPELINE_STATUSES.NO_CHANGE,
      explanationStatus: EXPLANATION_STATUSES.NO_CHANGE,
      notificationState: NOTIFICATION_STATES.NO_CHANGE,
      reason: null,
      missingContexts: missing,
      missingItems: [],
      noChangeReason: EXPLANATION_NO_CHANGE_REASONS.WEAK_EVIDENCE,
    };
  }

  function executeJob(job, tick) {
    serviceCost = { workerBlendCalls: 0, compositionBlendCalls: 0, storeDeriveCalls: 0 };
    const staleBefore = checkStaleJob(job);
    if (staleBefore !== null) {
      const outcome = cancelJobInternal(job, tick, {
        jobState: JOB_STATES.STALE,
        status: PIPELINE_STATUSES.STALE_JOB,
        code: staleBefore.late ? LEARNING_REASONS.LATE_RESULT : staleBefore.code,
        reason: staleBefore.late ? LEARNING_REASONS.LATE_RESULT : staleBefore.code,
        detail: staleBefore.detail,
        notificationState: staleBefore.late ? NOTIFICATION_STATES.STALE : NOTIFICATION_STATES.INVALIDATED,
        explanationStatus: EXPLANATION_STATUSES.ERROR,
        stale: true,
        staleKind: staleBefore.staleKind,
        releaseOrderFlag: true,
      });
      return outcome;
    }
    emitNotification({
      state: NOTIFICATION_STATES.ANALYZING,
      sessionId: job.sessionId,
      worldEpoch: job.worldEpoch,
      segmentId: job.segmentId,
      jobKey: job.jobKey,
      generationKey: job.generationKey,
      profileId: job.profileId,
      learningEpoch: job.learningEpoch,
      mode: job.mode,
      key: job.key,
      order: job.order,
      code: null,
      detail: null,
      missingItems: [],
    }, tick);
    const task = {
      jobKey: job.jobKey,
      generationKey: job.generationKey,
      order: job.order,
      key: job.key,
      payloadBytes: job.payloadBytes,
      episodeCount: job.episodeCount,
      run: () => runLearningWorkerTask(job.request, {
        tick,
        limits,
        prevalidated: true,
        payloadBytes: job.payloadBytes,
      }),
    };
    let slice;
    try {
      if (governor !== null) {
        slice = governor.run(task);
        if (slice && typeof slice.then === 'function') {
          const err = new Error('Governor returned a promise');
          err.code = LEARNING_REASONS.UNSUPPORTED_ASYNC_GOVERNOR;
          throw err;
        }
        if (slice === undefined) {
          const err = new Error('Governor did not return worker result');
          err.code = LEARNING_REASONS.WORKER_ERROR;
          throw err;
        }
      } else {
        slice = task.run();
      }
    } catch (error) {
      slice = {
        ok: false,
        status: 'FAILED',
        code: error && typeof error.code === 'string' && DOMAIN_REASON_SET.has(error.code)
          ? error.code
          : LEARNING_REASONS.WORKER_ERROR,
        reason: error && typeof error.code === 'string' && DOMAIN_REASON_SET.has(error.code)
          ? error.code
          : LEARNING_REASONS.WORKER_ERROR,
        detail: safeDetail(error),
        proposal: null,
        cost: {
          episodesDecoded: job.episodeCount,
          payloadBytes: job.payloadBytes,
          candidateValidations: 0,
          blendCalls: 0,
        },
      };
      counters.workerErrors += 1;
    }
    counters.workerSlices += 1;
    const sliceCost = slice && slice.cost && typeof slice.cost === 'object' ? slice.cost : {};
    serviceCost.workerBlendCalls += isFiniteNumber(sliceCost.blendCalls) ? sliceCost.blendCalls : 0;
    cost.workerBlendCalls += isFiniteNumber(sliceCost.blendCalls) ? sliceCost.blendCalls : 0;
    cost.episodesProcessed += job.episodeCount;
    cost.payloadBytesProcessed += job.payloadBytes;
    cost.candidateValidations += isFiniteNumber(sliceCost.candidateValidations) ? sliceCost.candidateValidations : 0;
    // If a re-entrant governor cancelled this job while the slice ran, keep
    // the terminal cancellation outcome and never compose it.
    if (JOB_TERMINAL_STATE_SET.has(job.state)) return job.outcome;
    if (!slice || slice.ok !== true || !slice.proposal) {
      const code = slice && typeof slice.code === 'string' && DOMAIN_REASON_SET.has(slice.code)
        ? slice.code
        : LEARNING_REASONS.WORKER_ERROR;
      const generation = generations.get(job.generationKey);
      releaseOrder(generation, job.order);
      const timing = completeTiming(job, tick);
      const draft = profileOutcomeDraft(job, failOutcomeDraft(job, code, slice?.detail ?? 'Worker slice failed', tick), tick);
      const outcome = finalizeJobOutcome(job, draft, tick);
      return outcome;
    }
    const staleAfter = checkStaleJob(job);
    if (staleAfter !== null) {
      const outcome = cancelJobInternal(job, tick, {
        jobState: JOB_STATES.STALE,
        status: PIPELINE_STATUSES.STALE_JOB,
        code: staleAfter.late ? LEARNING_REASONS.LATE_RESULT : staleAfter.code,
        detail: staleAfter.detail,
        notificationState: staleAfter.late ? NOTIFICATION_STATES.STALE : NOTIFICATION_STATES.INVALIDATED,
        explanationStatus: EXPLANATION_STATUSES.ERROR,
        stale: true,
        staleKind: staleAfter.staleKind,
        releaseOrderFlag: true,
      });
      return outcome;
    }
    let generation = generations.get(job.generationKey);
    if (!generation || generation.status === 'CANCELLED') {
      const outcome = cancelJobInternal(job, tick, {
        jobState: JOB_STATES.STALE,
        status: PIPELINE_STATUSES.STALE_JOB,
        code: LEARNING_REASONS.LATE_RESULT,
        detail: 'Generation is no longer active',
        notificationState: NOTIFICATION_STATES.STALE,
        explanationStatus: EXPLANATION_STATUSES.ERROR,
        stale: true,
        staleKind: 'GENERATION',
        releaseOrderFlag: true,
      });
      return outcome;
    }
    const proposal = slice.proposal;
    generation.proposalsByOrder.set(job.order, {
      jobKey: job.jobKey,
      order: job.order,
      segmentId: job.segmentId,
      key: proposal.key,
      proposal,
      tick,
    });
    let recomposition;
    try {
      recomposition = recomposeGeneration(generation, job, tick);
    } catch (error) {
      recomposition = {
        kind: 'compositionRejected',
        entry: jobEntry(generation, job),
        code: LEARNING_REASONS.COMPOSITION_REJECTED,
        detail: safeDetail(error),
      };
    }
    if (recomposition.kind === 'stale') {
      generation.proposalsByOrder.delete(job.order);
      releaseOrder(generation, job.order);
      const outcome = cancelJobInternal(job, tick, {
        jobState: JOB_STATES.STALE,
        status: PIPELINE_STATUSES.STALE_JOB,
        code: LEARNING_REASONS.STALE_BASE,
        detail: recomposition.detail,
        notificationState: NOTIFICATION_STATES.INVALIDATED,
        explanationStatus: EXPLANATION_STATUSES.ERROR,
        stale: true,
        staleKind: 'BASE',
        releaseOrderFlag: true,
      });
      return outcome;
    }
    if (recomposition.kind === 'failure' || recomposition.kind === 'compositionRejected' || recomposition.kind === 'storeRejected') {
      generation.proposalsByOrder.delete(job.order);
      releaseOrder(generation, job.order);
      const finishError = (code, detail, explanationStatus) => {
        completeTiming(job, tick);
        const draft = profileOutcomeDraft(job, {
          status: PIPELINE_STATUSES.FAILED,
          code,
          detail,
          jobCreated: true,
          versionCreated: false,
          versionId: null,
          existingVersionId: null,
          duplicate: false,
          replay: false,
          stale: false,
          staleKind: null,
          backpressure: false,
          cancelled: false,
          jobState: JOB_STATES.FAILED,
          explanationStatus,
          notificationState: explanationStatus === EXPLANATION_STATUSES.REJECTED
            ? NOTIFICATION_STATES.REJECTED
            : NOTIFICATION_STATES.ERROR,
          cost: {
            payloadBytes: job.payloadBytes,
            episodesDecoded: job.episodeCount,
            workerBlendCalls: serviceCost.workerBlendCalls,
            compositionBlendCalls: serviceCost.compositionBlendCalls,
            storeDeriveCalls: serviceCost.storeDeriveCalls,
          },
          timings: completeTiming(job, tick),
        }, tick);
        return finalizeJobOutcome(job, draft, tick);
      };
      if (recomposition.kind === 'compositionRejected') {
        return finishError(LEARNING_REASONS.COMPOSITION_REJECTED, recomposition.detail, EXPLANATION_STATUSES.REJECTED);
      }
      if (recomposition.kind === 'storeRejected') {
        const code = recomposition.code === LEARNING_REASONS.STORE_REJECTED
          ? LEARNING_REASONS.STORE_REJECTED
          : recomposition.code;
        return finishError(code, recomposition.detail, EXPLANATION_STATUSES.REJECTED);
      }
      return finishError(recomposition.code, recomposition.detail, recomposition.explanationStatus ?? EXPLANATION_STATUSES.ERROR);
    }
    if (recomposition.kind === 'deduplicated') {
      completeTiming(job, tick);
      const draft = profileOutcomeDraft(job, {
        status: PIPELINE_STATUSES.DEDUPLICATED,
        code: LEARNING_REASONS.SEGMENT_DUPLICATE,
        detail: 'Store returned the existing version for this segment',
        jobCreated: true,
        versionCreated: false,
        versionId: null,
        existingVersionId: recomposition.versionId,
        duplicate: true,
        replay: true,
        stale: false,
        staleKind: null,
        backpressure: false,
        cancelled: false,
        jobState: JOB_STATES.COMPLETED,
        duplicateVersionId: recomposition.versionId,
        cost: {
          payloadBytes: job.payloadBytes,
          episodesDecoded: job.episodeCount,
          workerBlendCalls: serviceCost.workerBlendCalls,
          compositionBlendCalls: serviceCost.compositionBlendCalls,
          storeDeriveCalls: serviceCost.storeDeriveCalls,
        },
        timings: completeTiming(job, tick),
      }, tick);
      generation.lastOutcomeStatus = PIPELINE_STATUSES.DEDUPLICATED;
      return finalizeJobOutcome(job, draft, tick);
    }
    if (recomposition.kind === 'noChange') {
      const kind = classifyNoChange(proposal);
      generation.lastOutcomeStatus = kind.status;
      completeTiming(job, tick);
      const timing = completeTiming(job, tick);
      const draft = profileOutcomeDraft(job, {
        status: kind.status,
        code: kind.status === PIPELINE_STATUSES.INSUFFICIENT_EVIDENCE ? kind.reason : null,
        reason: kind.reason,
        detail: null,
        jobCreated: true,
        versionCreated: false,
        versionId: null,
        existingVersionId: null,
        duplicate: false,
        replay: false,
        stale: false,
        staleKind: null,
        backpressure: false,
        cancelled: false,
        jobState: JOB_STATES.COMPLETED,
        explanationStatus: kind.explanationStatus,
        notificationState: kind.notificationState,
        noChangeReason: kind.noChangeReason,
        missingContexts: kind.missingContexts,
        missingItems: kind.missingItems,
        contexts: proposal.contexts,
        effectiveEpisodeCount: proposal.effectiveEpisodeCount,
        quality: proposal.quality,
        uncertainty: proposal.uncertainty,
        confidenceState: proposal.confidenceState,
        candidateStatus: proposal.candidateStatus,
        evidenceState: proposal.evidenceState,
        resolution: proposal.resolution,
        reasonCodes: proposal.reasons,
        evidenceDistinctEpisodes: proposal.evidenceDistinctEpisodes,
        cost: {
          payloadBytes: job.payloadBytes,
          episodesDecoded: job.episodeCount,
          workerBlendCalls: serviceCost.workerBlendCalls,
          compositionBlendCalls: serviceCost.compositionBlendCalls,
          storeDeriveCalls: serviceCost.storeDeriveCalls,
        },
        timings: timing,
      }, tick);
      return finalizeJobOutcome(job, draft, tick);
    }
    // recomposition.kind === 'version'
    generation.lastOutcomeStatus = recomposition.status;
    const { version, parent, explanationChanges, deltaChanges, orderedEntries } = recomposition;
    const firstProposal = orderedEntries[orderedEntries.length - 1].proposal;
    const timing = completeTiming(job, tick);
    let publicationInfo = null;
    if (onVersionComposed !== null) {
      try {
        publicationInfo = onVersionComposed({
          version,
          parentVersion: parent,
          generation,
          job,
          proposal,
          outcomeStatus: recomposition.status,
          changes: explanationChanges,
          deltaChanges,
          tick,
        }) ?? null;
      } catch (error) {
        publicationInfo = {
          commandCreated: false,
          deferred: false,
          error: LEARNING_REASONS.PUBLICATION_FAILED,
          detail: safeDetail(error),
        };
      }
    }
    const changesContexts = [];
    for (const change of explanationChanges) {
      for (const context of change.contexts) pushUnique(changesContexts, context);
    }
    const draft = profileOutcomeDraft(job, {
      status: recomposition.status,
      code: null,
      reason: null,
      detail: null,
      jobCreated: true,
      versionCreated: true,
      versionId: version.versionId,
      existingVersionId: null,
      duplicate: false,
      replay: false,
      stale: false,
      staleKind: null,
      backpressure: false,
      cancelled: false,
      jobState: JOB_STATES.COMPLETED,
      explanationStatus: EXPLANATION_STATUSES.CHANGED,
      notificationState: NOTIFICATION_STATES.RESULT,
      changes: explanationChanges,
      contexts: changesContexts,
      effectiveEpisodeCount: firstProposal.effectiveEpisodeCount,
      quality: firstProposal.quality,
      uncertainty: firstProposal.uncertainty,
      confidenceState: firstProposal.confidenceState,
      candidateStatus: firstProposal.candidateStatus,
      evidenceState: firstProposal.evidenceState,
      resolution: firstProposal.resolution,
      reasonCodes: firstProposal.reasons,
      publication: publicationInfo,
      versionSummary: {
        versionId: version.versionId,
        profileId: version.profileId,
        parentVersionId: version.parentVersionId,
        checksum: version.checksum,
        depth: version.depth,
        schemaVersion: version.schemaVersion,
        catalogVersion: version.catalogVersion,
        engineVersion: version.engineVersion,
        provenanceOrigin: version.provenance?.origin ?? null,
      },
      cost: {
        payloadBytes: job.payloadBytes,
        episodesDecoded: job.episodeCount,
        workerBlendCalls: serviceCost.workerBlendCalls,
        compositionBlendCalls: serviceCost.compositionBlendCalls,
        storeDeriveCalls: serviceCost.storeDeriveCalls,
      },
      timings: timing,
    }, tick);
    return finalizeJobOutcome(job, draft, tick);
  }

  function stepInternal(tickInput) {
    const tick = tickInput;
    if (disposed) {
      return {
        ok: false,
        status: 'DISPOSED',
        processed: 0,
        pending: pending.length,
        paused,
        active: null,
        outcome: null,
        tick,
      };
    }
    if (paused) {
      return {
        ok: true,
        status: 'PAUSED',
        processed: 0,
        pending: pending.length,
        paused: true,
        active: null,
        outcome: null,
        tick,
      };
    }
    if (activeJobKey !== null) {
      return {
        ok: true,
        status: 'BUSY',
        processed: 0,
        pending: pending.length,
        paused: false,
        active: copyJob(jobs.get(activeJobKey)),
        outcome: null,
        tick,
      };
    }
    if (pending.length === 0) {
      return {
        ok: true,
        status: 'IDLE',
        processed: 0,
        pending: 0,
        paused: false,
        active: null,
        outcome: null,
        tick,
      };
    }
    const sorted = pctSortJobKeys(pending);
    const jobKey = sorted[0];
    const job = jobs.get(jobKey);
    removeFromPending(jobKey);
    if (!job) {
      return {
        ok: true,
        status: 'IDLE',
        processed: 0,
        pending: pending.length,
        paused: false,
        active: null,
        outcome: null,
        tick,
      };
    }
    activeJobKey = job.jobKey;
    job.state = JOB_STATES.RUNNING;
    job.startedAtTick = tick;
    let outcome;
    try {
      outcome = executeJob(job, tick);
    } catch (error) {
      if (!JOB_TERMINAL_STATE_SET.has(job.state)) {
        const timing = completeTiming(job, tick);
        const draft = profileOutcomeDraft(job, failOutcomeDraft(job, LEARNING_REASONS.WORKER_ERROR, safeDetail(error), tick), tick);
        outcome = finalizeJobOutcome(job, draft, tick);
      } else {
        outcome = job.outcome;
      }
    } finally {
      if (activeJobKey === job.jobKey) activeJobKey = null;
    }
    return {
      ok: true,
      status: outcome ? outcome.status : 'FAILED',
      processed: 1,
      pending: pending.length,
      paused: false,
      active: null,
      jobKey: job.jobKey,
      jobState: job.state,
      outcome,
      tick,
    };
  }

  function drainInternal(tick, maxJobs) {
    const outcomesRun = [];
    const limit = maxJobs === undefined || maxJobs === null ? Number.POSITIVE_INFINITY : maxJobs;
    while (outcomesRun.length < limit) {
      const stepResult = stepInternal(tick);
      if (stepResult.processed === 0) break;
      outcomesRun.push(stepResult.outcome);
    }
    return Object.freeze({
      ok: true,
      status: outcomesRun.length > 0 ? 'DRAINED' : (paused ? 'PAUSED' : 'IDLE'),
      processed: outcomesRun.length,
      outcomes: Object.freeze(outcomesRun),
      pending: pending.length,
      paused,
      active: activeJobKey === null ? null : copyJob(jobs.get(activeJobKey)),
      tick,
    });
  }

  function step(options = {}) {
    const tick = resolveTickArg(options, lastTick);
    if (tick > lastTick) lastTick = tick;
    try { notificationFeed.expire(lastTick); } catch { /* feed keeps prior state */ }
    return deepFreeze(stepInternal(tick));
  }

  function drain(options = {}) {
    const tick = resolveTickArg(options, lastTick);
    if (tick > lastTick) lastTick = tick;
    try { notificationFeed.expire(lastTick); } catch { /* feed keeps prior state */ }
    let maxJobs = Number.POSITIVE_INFINITY;
    if (isPlainObject(options) && options.maxJobs !== undefined && options.maxJobs !== null) {
      maxJobs = readNonNegativeIntegerOption(options.maxJobs, 'maxJobs', 1, null, Number.POSITIVE_INFINITY);
    }
    return deepFreeze(drainInternal(tick, maxJobs));
  }

  function observeTick(tickInput) {
    const tick = resolveTickArg(tickInput, lastTick, { allowMissing: false });
    if (tick > lastTick) lastTick = tick;
    try { notificationFeed.expire(lastTick); } catch { /* feed keeps prior state */ }
    return lastTick;
  }

  function pause(options = {}) {
    if (disposed) return deepFreeze({ ok: false, status: 'DISPOSED', paused: true, cancelledActive: 0 });
    const tick = resolveTickArg(options, lastTick);
    if (tick > lastTick) lastTick = tick;
    if (paused) {
      return deepFreeze({
        ok: true, status: 'PAUSED', paused: true, alreadyPaused: true,
        cancelledActive: 0, pending: pending.length, tick, reason: pauseReason,
      });
    }
    paused = true;
    const reason = typeof options.reason === 'string' && DOMAIN_REASON_SET.has(options.reason)
      ? options.reason
      : LEARNING_REASONS.PAUSED;
    pauseReason = reason;
    let cancelledActive = 0;
    if (activeJobKey !== null) {
      const activeJob = jobs.get(activeJobKey);
      if (activeJob) {
        cancelJobInternal(activeJob, tick, {
          jobState: JOB_STATES.CANCELLED,
          status: PIPELINE_STATUSES.FAILED,
          code: LEARNING_REASONS.PAUSED,
          detail: 'Active job cancelled by pause',
          notificationState: NOTIFICATION_STATES.CANCELLED,
          explanationStatus: EXPLANATION_STATUSES.ERROR,
          releaseOrderFlag: true,
        });
        cancelledActive = 1;
      }
      activeJobKey = null;
    }
    return deepFreeze({
      ok: true, status: 'PAUSED', paused: true, alreadyPaused: false,
      cancelledActive, pending: pending.length, tick, reason,
    });
  }

  function resume(options = {}) {
    if (disposed) return deepFreeze({ ok: false, status: 'DISPOSED', paused: true, resumed: false });
    const tick = resolveTickArg(options, lastTick);
    if (tick > lastTick) lastTick = tick;
    if (!paused) {
      return deepFreeze({
        ok: true, status: 'RESUMED', paused: false, resumed: false,
        alreadyResumed: true, pending: pending.length, tick,
      });
    }
    paused = false;
    pauseReason = null;
    if (autoDispatch && pending.length > 0 && !disposed) scheduleDispatch();
    return deepFreeze({
      ok: true, status: 'RESUMED', paused: false, resumed: true,
      alreadyResumed: false, pending: pending.length, tick,
    });
  }

  function cancelGeneration(identity, options = {}) {
    if (disposed) {
      return deepFreeze({
        ok: false, status: 'DISPOSED', cancelled: 0, cancelledJobs: Object.freeze([]),
        generationKeys: Object.freeze([]), reason: LEARNING_REASONS.DISPOSED,
      });
    }
    const id = isPlainObject(identity) ? identity : {};
    const tick = resolveTickArg(options, lastTick);
    if (tick > lastTick) lastTick = tick;
    const reasonRaw = id.reason ?? options.reason ?? LEARNING_REASONS.CANCELLED_BY_PROFILE_CHANGE;
    const reason = typeof reasonRaw === 'string' && DOMAIN_REASON_SET.has(reasonRaw)
      ? reasonRaw
      : LEARNING_REASONS.CANCELLED_BY_PROFILE_CHANGE;
    const filterProfileId = isBoundedId(id.profileId) ? id.profileId : null;
    const filterPlayerId = isBoundedId(id.playerId) ? id.playerId : null;
    const filterEpoch = isNonNegativeSafeInteger(id.learningEpoch) ? id.learningEpoch : null;
    const filterBase = isBoundedId(id.baseVersionId) ? id.baseVersionId : null;
    const matches = (job) => (
      (filterProfileId === null || job.profileId === filterProfileId)
      && (filterPlayerId === null || job.playerId === filterPlayerId)
      && (filterEpoch === null || job.learningEpoch === filterEpoch)
      && (filterBase === null || job.baseVersionId === filterBase)
    );
    const cancelledJobs = [];
    const generationKeys = new Set();
    const jobKeys = [...jobs.keys()];
    for (const key of jobKeys) {
      const job = jobs.get(key);
      if (!job || !matches(job)) continue;
      if (job.state !== JOB_STATES.QUEUED && job.state !== JOB_STATES.RUNNING) continue;
      const code = reason === LEARNING_REASONS.CANCELLED_BY_PROFILE_CHANGE
        ? LEARNING_REASONS.CANCELLED_BY_PROFILE_CHANGE
        : reason;
      cancelJobInternal(job, tick, {
        jobState: JOB_STATES.STALE,
        status: PIPELINE_STATUSES.STALE_JOB,
        code,
        detail: `Generation invalidated by ${reason}`,
        notificationState: NOTIFICATION_STATES.INVALIDATED,
        explanationStatus: EXPLANATION_STATUSES.ERROR,
        stale: true,
        staleKind: 'GENERATION',
        releaseOrderFlag: true,
      });
      cancelledJobs.push(key);
      generationKeys.add(job.generationKey);
    }
    for (const [key, generation] of generations) {
      if (filterProfileId !== null && generation.profileId !== filterProfileId) continue;
      if (filterPlayerId !== null && generation.playerId !== filterPlayerId) continue;
      if (filterEpoch !== null && generation.learningEpoch !== filterEpoch) continue;
      if (filterBase !== null && generation.baseVersionId !== filterBase) continue;
      generation.status = 'CANCELLED';
      generationKeys.add(key);
    }
    if (filterProfileId !== null && filterEpoch !== null && filterBase !== null) {
      const derived = deriveGenerationKey({
        profileId: filterProfileId,
        learningEpoch: filterEpoch,
        baseVersionId: filterBase,
      });
      if (derived !== null) generationKeys.add(derived);
    }
    for (const key of generationKeys) markGenerationCancelled(key, reason, tick);
    return deepFreeze({
      ok: true,
      status: 'CANCELLED',
      cancelled: cancelledJobs.length,
      cancelledJobs: Object.freeze(cancelledJobs),
      generationKeys: Object.freeze([...generationKeys].sort(compareCodeUnits)),
      reason,
      tick,
    });
  }

  function resetSession(options = {}) {
    if (disposed) {
      return deepFreeze({
        ok: false, status: 'DISPOSED', reset: false, cancelled: 0,
        cancelledJobs: Object.freeze([]), pending: 0, running: 0,
      });
    }
    const tick = resolveTickArg(options, lastTick);
    if (tick > lastTick) lastTick = tick;
    const reason = typeof options.reason === 'string' && DOMAIN_REASON_SET.has(options.reason)
      ? options.reason
      : LEARNING_REASONS.SESSION_RESET;
    const cancelledJobs = [];
    const jobKeys = [...jobs.keys()];
    for (const key of jobKeys) {
      const job = jobs.get(key);
      if (!job) continue;
      if (job.state !== JOB_STATES.QUEUED && job.state !== JOB_STATES.RUNNING) continue;
      cancelJobInternal(job, tick, {
        jobState: JOB_STATES.CANCELLED,
        status: PIPELINE_STATUSES.FAILED,
        code: reason,
        detail: `Job cancelled by session reset (${reason})`,
        notificationState: NOTIFICATION_STATES.CANCELLED,
        explanationStatus: EXPLANATION_STATUSES.ERROR,
        releaseOrderFlag: true,
      });
      cancelledJobs.push(key);
    }
    pending = [];
    queuedBytes = 0;
    generations.clear();
    generationOrder.length = 0;
    cancelledGenerations.clear();
    if (internalContext !== null) {
      const next = { ...internalContext };
      let changed = false;
      if (isBoundedId(options.sessionId)) { next.sessionId = options.sessionId; changed = true; }
      if (isNonNegativeSafeInteger(options.worldEpoch)) { next.worldEpoch = options.worldEpoch; changed = true; }
      if (isBoundedId(options.playerId)) { next.playerId = options.playerId; changed = true; }
      if (changed) internalContext = normalizeWorkerContext(next);
    }
    if (typeof getContext === 'function' && (isBoundedId(options.sessionId) || isNonNegativeSafeInteger(options.worldEpoch) || isBoundedId(options.playerId))) {
      // Host-owned context is updated by the caller; keep internal fallback in sync.
      if (internalContext !== null) {
        const next = { ...internalContext };
        if (isBoundedId(options.sessionId)) next.sessionId = options.sessionId;
        if (isNonNegativeSafeInteger(options.worldEpoch)) next.worldEpoch = options.worldEpoch;
        if (isBoundedId(options.playerId)) next.playerId = options.playerId;
        internalContext = normalizeWorkerContext(next);
      }
    }
    return deepFreeze({
      ok: true,
      status: 'RESET',
      reset: true,
      cancelled: cancelledJobs.length,
      cancelledJobs: Object.freeze(cancelledJobs),
      pending: 0,
      running: 0,
      tick,
      sessionId: internalContext ? internalContext.sessionId : (isBoundedId(options.sessionId) ? options.sessionId : null),
      worldEpoch: internalContext ? internalContext.worldEpoch : (isNonNegativeSafeInteger(options.worldEpoch) ? options.worldEpoch : null),
      reason,
    });
  }

  function dispose() {
    if (disposed) {
      return deepFreeze({
        ok: true, status: 'DISPOSED', disposed: true, alreadyDisposed: true,
        removedJobs: 0, removedPending: 0, cancelledActive: 0,
      });
    }
    let cancelledActive = 0;
    if (activeJobKey !== null) {
      if (governor && typeof governor.cancel === 'function') {
        try { governor.cancel(activeJobKey, LEARNING_REASONS.DISPOSED); } catch { /* best effort */ }
      }
      cancelledActive = 1;
      activeJobKey = null;
    }
    const removedJobs = jobs.size;
    const removedPending = pending.length;
    pending = [];
    queuedBytes = 0;
    jobs.clear();
    terminalJobOrder.length = 0;
    generations.clear();
    generationOrder.length = 0;
    outcomes.length = 0;
    explanations.length = 0;
    disposed = true;
    return deepFreeze({
      ok: true,
      status: 'DISPOSED',
      disposed: true,
      alreadyDisposed: false,
      removedJobs,
      removedPending,
      cancelledActive,
    });
  }

  function getJob(jobKey) {
    if (typeof jobKey !== 'string') return null;
    const job = jobs.get(jobKey);
    return job ? copyJob(job) : null;
  }

  function listJobs() {
    const list = [...jobs.values()].sort((left, right) => left.ticket - right.ticket);
    return Object.freeze(list.map((job) => copyJob(job)));
  }

  function listQueued() {
    return Object.freeze(pctSortJobKeys(pending).map((jobKey) => copyJob(jobs.get(jobKey))));
  }

  function getActiveJob() {
    if (activeJobKey === null) return null;
    return copyJob(jobs.get(activeJobKey));
  }

  function listOutcomes() {
    return Object.freeze([...outcomes]);
  }

  function getLastOutcome() {
    return outcomes.length > 0 ? outcomes[outcomes.length - 1] : null;
  }

  function listExplanations() {
    return Object.freeze([...explanations]);
  }

  function getLastExplanation() {
    return explanations.length > 0 ? explanations[explanations.length - 1] : null;
  }

  function getNotifications(tickArg) {
    return getVisibleNotifications(tickArg);
  }

  function listNotifications(tickArg) {
    return getVisibleNotifications(tickArg);
  }

  function recordExternalOutcome(draftInput) {
    if (disposed || !isPlainObject(draftInput)) return null;
    const draftTick = resolveTickArg(draftInput.tick, lastTick);
    if (draftTick > lastTick) lastTick = draftTick;
    const {
      counterKind = null,
      cost: draftCost = null,
      timings: draftTimings = null,
      ...rest
    } = draftInput;
    const draft = {
      status: PIPELINE_STATUSES.FAILED,
      code: null,
      detail: null,
      jobCreated: false,
      versionCreated: false,
      versionId: null,
      existingVersionId: null,
      duplicate: false,
      replay: false,
      stale: false,
      staleKind: null,
      backpressure: false,
      cancelled: false,
      jobState: null,
      ticket: null,
      tick: draftTick,
      queuedAtTick: null,
      startedAtTick: null,
      finishedAtTick: draftTick,
      ...rest,
      tick: draftTick,
      cost: {
        payloadBytes: 0,
        episodesDecoded: 0,
        workerBlendCalls: 0,
        compositionBlendCalls: 0,
        storeDeriveCalls: 0,
        ...(isPlainObject(draftCost) ? draftCost : {}),
      },
      timings: isPlainObject(draftTimings) ? draftTimings : null,
    };
    const recorded = recordOutcomeInternal(draft);
    if (counterKind === 'stale') counters.stale += 1;
    else if (counterKind === 'failed') counters.failed += 1;
    else if (counterKind === 'cancelled') counters.cancelled += 1;
    else if (counterKind === 'completed') counters.completed += 1;
    return recorded.outcome;
  }

  function stats() {
    return deepFreeze({
      version: LEARNING_VERSION,
      schemaVersion: LEARNING_SCHEMA_VERSION,
      units: LEARNING_UNITS,
      tickHz: LEARNING_TICK_HZ,
      fixedDt: LEARNING_FIXED_DT,
      engineVersion,
      disposed,
      paused,
      pauseReason,
      autoDispatch,
      lastTick,
      pending: pending.length,
      running: activeJobKey === null ? 0 : 1,
      activeJobKey,
      queuedBytes,
      jobs: jobs.size,
      outcomes: outcomes.length,
      explanations: explanations.length,
      generations: generations.size,
      cancelledGenerations: cancelledGenerations.size,
      context: internalContext ? copyFrozen(internalContext) : null,
      currentContext: currentContext() ? copyFrozen(currentContext()) : null,
      counters: Object.freeze({ ...counters }),
      cost: Object.freeze({ ...cost, queuedBytes }),
      timings: deepFreeze({ ...timings, last: timings.last ? copyFrozen(timings.last) : null }),
      notifications: notificationFeed.stats(),
      limits: Object.freeze({
        maxPending: limits.maxPending,
        maxQueueBytes: limits.maxQueueBytes,
        maxProposalsPerEpoch: limits.maxProposalsPerEpoch,
        maxPayloadEpisodes: limits.maxPayloadEpisodes,
        maxPayloadBytes: limits.maxPayloadBytes,
        maxHistory: limits.maxHistory,
        maxExplanations: limits.maxExplanations,
      }),
      costCounters: deepFreeze({ ...cost }),
      timingsCounters: deepFreeze({ ...timings, last: timings.last ? copyFrozen(timings.last) : null }),
    });
  }

  return Object.freeze({
    version: LEARNING_VERSION,
    engineVersion,
    limits,
    submit,
    step,
    drain,
    pause,
    resume,
    resetSession,
    cancelGeneration,
    observeTick,
    setContext,
    getContext: () => {
      const ctx = currentContext();
      return ctx ? copyFrozen(ctx) : null;
    },
    getJob,
    listJobs,
    listQueued,
    getActiveJob,
    listOutcomes,
    getLastOutcome,
    listExplanations,
    getLastExplanation,
    listNotifications,
    getNotifications,
    getVisibleNotifications,
    pushNotification: (eventInput, tickArg) => {
      if (disposed) return null;
      const tick = resolveTickArg(tickArg, lastTick);
      return emitNotification(eventInput, tick);
    },
    recordExternalOutcome,
    stats,
    getStats: stats,
    dispose,
    isDisposed: () => disposed,
  });
}

/* -------------------------------------------------------------------------- */
/* Live learning loop: closed segment adapter, projection and publication     */
/* -------------------------------------------------------------------------- */

function normalizeLiveContext(raw) {
  if (!isPlainObject(raw)) return null;
  for (const field of ['playerId', 'profileId', 'baseVersionId', 'sessionId']) {
    if (!isBoundedId(raw[field])) return null;
  }
  const learningEpoch = raw.learningEpoch === undefined ? 0 : raw.learningEpoch;
  const worldEpoch = raw.worldEpoch === undefined ? 0 : raw.worldEpoch;
  if (!isNonNegativeSafeInteger(learningEpoch) || !isNonNegativeSafeInteger(worldEpoch)) return null;
  return Object.freeze({
    playerId: raw.playerId,
    profileId: raw.profileId,
    learningEpoch,
    baseVersionId: raw.baseVersionId,
    sessionId: raw.sessionId,
    worldEpoch,
  });
}

function liveContextEqual(left, right) {
  if (!left || !right) return false;
  return left.playerId === right.playerId
    && left.profileId === right.profileId
    && left.learningEpoch === right.learningEpoch
    && left.baseVersionId === right.baseVersionId
    && left.sessionId === right.sessionId
    && left.worldEpoch === right.worldEpoch;
}

/**
 * Create the live learning loop over a fixed profile store, an evidence ledger
 * (created when not injected), the PBI 295 estimator and an optional PBI 296
 * activation controller. Closed eligible LEARNING segments are projected into
 * one deterministic key job (STOP facts first, then signals/following/
 * longitudinal, urban speed, residential speed), submitted to the serial
 * worker and composed into at most one immutable version per segment. The loop
 * handles profile/epoch/base invalidation, pause/resume, session reset, deferred
 * publication for the next common tick and real PUBLISHED notification only
 * after an APPLIED activation result. Options:
 * `{ store, ledger?, ledgerOptions?, activation?, context?, tick?,
 *    activeVersionId?, limits?, maxPending?, maxQueueBytes?, autoDispatch?,
 *    governor?, scheduleMicrotask?, notificationFeed?, notificationFeedOptions?,
 *    onActivationApplied? }`.
 */
export function createLiveLearningLoop(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createLiveLearningLoop options must be a plain object');
  const store = options.store;
  if (!store || typeof store !== 'object'
    || typeof store.getVersion !== 'function'
    || typeof store.derive !== 'function'
    || typeof store.listVersions !== 'function') {
    throw new TypeError('store port with getVersion, derive and listVersions is required');
  }
  const engineVersion = options.engineVersion ?? store.engineVersion ?? null;
  if (!isBoundedId(engineVersion)) throw new TypeError('engineVersion is required');
  if (typeof store.engineVersion === 'string' && store.engineVersion !== engineVersion) {
    throw new TypeError('engineVersion does not match the store');
  }
  let ledger = options.ledger ?? null;
  if (ledger === null) {
    const ledgerOptions = options.ledgerOptions;
    if (ledgerOptions !== undefined && !isPlainObject(ledgerOptions)) {
      throw new TypeError('ledgerOptions must be a plain object');
    }
    ledger = createEvidenceLedger(ledgerOptions ?? {});
  }
  if (!ledger || typeof ledger !== 'object'
    || typeof ledger.record !== 'function'
    || typeof ledger.getKeyEvidence !== 'function'
    || typeof ledger.stats !== 'function') {
    throw new TypeError('ledger port must expose record, getKeyEvidence and stats');
  }
  const activation = options.activation ?? null;
  if (activation !== null) {
    if (!isPlainObject(activation)
      || typeof activation.publish !== 'function'
      || typeof activation.applyAt !== 'function'
      || typeof activation.getPendingCommand !== 'function') {
      throw new TypeError('activation controller port must expose publish, applyAt and getPendingCommand');
    }
  }
  let liveContext = normalizeLiveContext(options.context !== undefined ? options.context : options);
  if (liveContext === null) {
    throw new TypeError('context must provide valid playerId, profileId, baseVersionId, sessionId and epochs');
  }
  let activeVersionId = options.activeVersionId ?? liveContext.baseVersionId;
  if (!isBoundedId(activeVersionId)) throw new TypeError('activeVersionId is invalid');
  let tick = readNonNegativeIntegerOption(
    options.tick !== undefined ? options.tick : options.initialTick,
    'tick', 0, null, 0,
  );
  let disposed = false;
  let worker = null;
  let lastNotificationTick = null;
  let pendingPublication = null;
  let lastPublication = null;
  let appliedPublicationCount = 0;
  let appliedPublications = [];
  let activationFailures = [];
  let notificationFeed = options.notificationFeed ?? null;
  if (notificationFeed !== null) {
    if (typeof notificationFeed !== 'object'
      || typeof notificationFeed.push !== 'function'
      || typeof notificationFeed.list !== 'function'
      || typeof notificationFeed.stats !== 'function'
      || typeof notificationFeed.expire !== 'function') {
      throw new TypeError('notificationFeed port is invalid');
    }
  } else {
    if (options.notificationFeedOptions !== undefined && !isPlainObject(options.notificationFeedOptions)) {
      throw new TypeError('notificationFeedOptions must be a plain object');
    }
    notificationFeed = createNotificationFeed(options.notificationFeedOptions ?? {});
  }
  const liveCounters = {
    segmentsSeen: 0,
    skippedManual: 0,
    skippedIneligible: 0,
    skippedIncomplete: 0,
    deduplicated: 0,
    duplicateSegments: 0,
    stale: 0,
    failed: 0,
    jobsQueued: 0,
    backpressure: 0,
    versionsComposed: 0,
    recomposed: 0,
    publicationsRequested: 0,
    activationCommandsCreated: 0,
    activationDeferred: 0,
    activationsApplied: 0,
    activationRejected: 0,
    noChange: 0,
    insufficientEvidence: 0,
    preQueueErrors: 0,
    publicationFailures: 0,
  };
  const submittedSegments = new Map();
  const submittedSegmentOrder = [];
  const segmentCloseTicks = new Map();
  const segmentCloseTickOrder = [];
  const autoOrderByGeneration = new Map();
  const versionOrigins = new Map();
  const versionOriginOrder = [];

  function bumpLiveCounter(name, amount = 1) {
    if (Object.prototype.hasOwnProperty.call(liveCounters, name)) {
      liveCounters[name] += amount;
    }
  }

  function normalizeLiveOrderCandidate(raw) {
    if (raw === undefined || raw === null) return undefined;
    return isNonNegativeSafeInteger(raw) ? raw : null;
  }

  function nextAutoOrder(generationKey) {
    return autoOrderByGeneration.get(generationKey) ?? 1;
  }

  function bumpAutoOrder(generationKey) {
    const current = autoOrderByGeneration.get(generationKey) ?? 1;
    autoOrderByGeneration.set(generationKey, current + 1);
    while (autoOrderByGeneration.size > LEARNING_LIMITS.maxGenerations) {
      const oldest = autoOrderByGeneration.keys().next().value;
      autoOrderByGeneration.delete(oldest);
    }
  }

  function rememberSegmentCloseTick(segmentId, value) {
    if (!isBoundedId(segmentId)) return;
    if (!segmentCloseTicks.has(segmentId)) segmentCloseTickOrder.push(segmentId);
    segmentCloseTicks.set(segmentId, value);
    while (segmentCloseTickOrder.length > 512) {
      const oldest = segmentCloseTickOrder.shift();
      segmentCloseTicks.delete(oldest);
    }
  }

  function rememberSubmittedSegment(profileId, segmentId, info) {
    const key = `${profileId}\u0000${segmentId}`;
    if (!submittedSegments.has(key)) submittedSegmentOrder.push(key);
    submittedSegments.set(key, info);
    while (submittedSegmentOrder.length > LEARNING_LIMITS.maxSeenSegments) {
      const oldest = submittedSegmentOrder.shift();
      submittedSegments.delete(oldest);
    }
  }

  function rememberVersionOrigin(versionId, origin) {
    if (!isBoundedId(versionId)) return;
    if (!versionOrigins.has(versionId)) versionOriginOrder.push(versionId);
    versionOrigins.set(versionId, Object.freeze({ ...origin, versionId }));
    while (versionOriginOrder.length > 256) {
      const oldest = versionOriginOrder.shift();
      versionOrigins.delete(oldest);
    }
  }

  function resolveLiveTick(arg, fallback = tick) {
    return resolveTickArg(arg, fallback);
  }

  function advanceInternalTick(value) {
    if (value > tick) tick = value;
    if (notificationFeed && typeof notificationFeed.expire === 'function') {
      try { notificationFeed.expire(tick); } catch { /* feed keeps prior state */ }
    }
    return tick;
  }

  function simpleFailure(code, detail, extra = {}) {
    return deepFreeze({
      ok: false,
      status: 'FAILED',
      pipelineStatus: 'FAILED',
      accepted: false,
      code,
      reason: code,
      detail: typeof detail === 'string' ? detail.slice(0, LEARNING_LIMITS.detailCodeUnits) : null,
      jobCreated: false,
      versionCreated: false,
      versionId: null,
      published: false,
      ...extra,
    });
  }

  function fallbackIdentity() {
    const segmentId = 'profile-activation';
    const order = 0;
    return {
      playerId: liveContext.playerId,
      profileId: liveContext.profileId,
      learningEpoch: liveContext.learningEpoch,
      baseVersionId: liveContext.baseVersionId,
      sessionId: liveContext.sessionId,
      worldEpoch: liveContext.worldEpoch,
      mode: 'LEARNING',
      segmentId,
      order,
      key: V1_PARAMETER_KEYS[0],
      jobKey: deriveJobKey({ segmentId, order }),
      generationKey: deriveGenerationKey({
        profileId: liveContext.profileId,
        learningEpoch: liveContext.learningEpoch,
        baseVersionId: liveContext.baseVersionId,
      }),
      ticket: null,
      tick,
    };
  }

  function buildIdentityForSegment(segment, order, key) {
    if (!isPlainObject(segment)) return null;
    const segmentId = isBoundedId(segment.segmentId) ? segment.segmentId : null;
    if (segmentId === null) return null;
    const safeOrder = isNonNegativeSafeInteger(order) ? order : 0;
    const profileId = isBoundedId(segment.profileId) ? segment.profileId : liveContext.profileId;
    const learningEpoch = isNonNegativeSafeInteger(segment.learningEpoch) ? segment.learningEpoch : liveContext.learningEpoch;
    const baseVersionId = isBoundedId(segment.baseVersionId) ? segment.baseVersionId : liveContext.baseVersionId;
    const generationKey = deriveGenerationKey({ profileId, learningEpoch, baseVersionId });
    if (generationKey === null) return null;
    return {
      playerId: isBoundedId(segment.playerId) ? segment.playerId : liveContext.playerId,
      profileId,
      learningEpoch,
      baseVersionId,
      sessionId: isBoundedId(segment.sessionId) ? segment.sessionId : liveContext.sessionId,
      worldEpoch: isNonNegativeSafeInteger(segment.worldEpoch) ? segment.worldEpoch : liveContext.worldEpoch,
      mode: 'LEARNING',
      segmentId,
      order: safeOrder,
      key: typeof key === 'string' && isBoundedId(key) ? key : V1_PARAMETER_KEYS[0],
      jobKey: deriveJobKey({ segmentId, order: safeOrder }),
      generationKey,
      ticket: null,
      tick,
    };
  }

  function fallbackOriginForVersion(versionId, version) {
    const existing = versionOrigins.get(versionId);
    if (existing) return existing;
    const provenanceSegment = version && version.provenance && isBoundedId(version.provenance.segmentId)
      ? version.provenance.segmentId
      : null;
    const sourceSegment = version && Array.isArray(version.sourceSegmentIds) && version.sourceSegmentIds.length > 0
      && isBoundedId(version.sourceSegmentIds[version.sourceSegmentIds.length - 1])
      ? version.sourceSegmentIds[version.sourceSegmentIds.length - 1]
      : null;
    const segmentId = provenanceSegment ?? sourceSegment ?? 'profile-activation';
    const order = 0;
    const deltaKey = version && version.delta && Array.isArray(version.delta.changes)
      && version.delta.changes.length > 0 && typeof version.delta.changes[0].key === 'string'
      ? version.delta.changes[0].key
      : V1_PARAMETER_KEYS[0];
    const profileId = version && isBoundedId(version.profileId) ? version.profileId : liveContext.profileId;
    const learningEpoch = liveContext.profileId === profileId ? liveContext.learningEpoch : 0;
    const baseVersionId = version && isBoundedId(version.parentVersionId) ? version.parentVersionId : liveContext.baseVersionId;
    return {
      playerId: liveContext.playerId,
      profileId,
      learningEpoch,
      baseVersionId,
      sessionId: liveContext.sessionId,
      worldEpoch: liveContext.worldEpoch,
      mode: 'LEARNING',
      segmentId,
      order,
      key: deltaKey,
      jobKey: deriveJobKey({ segmentId, order }),
      generationKey: deriveGenerationKey({ profileId, learningEpoch, baseVersionId }),
      ticket: null,
      tick,
    };
  }

  function recordLiveExternal(draft) {
    if (worker === null || disposed) return null;
    return worker.recordExternalOutcome(draft);
  }

  function recordLiveFailure(segment, reads, {
    status = PIPELINE_STATUSES.FAILED,
    code,
    detail,
    explanationStatus = EXPLANATION_STATUSES.ERROR,
    notificationState = NOTIFICATION_STATES.ERROR,
    stale = false,
    staleKind = null,
    duplicate = false,
    counterKind = 'failed',
    key = null,
    orderOverride = null,
  }) {
    const explicitOrder = resolveExplicitOrder(segment, reads);
    const order = orderOverride !== null && isNonNegativeSafeInteger(orderOverride)
      ? orderOverride
      : (isNonNegativeSafeInteger(explicitOrder) ? explicitOrder : 0);
    const identity = buildIdentityForSegment(segment, order, key);
    if (identity === null) return simpleFailure(code, detail, { stale, duplicate });
    const tickNow = resolveLiveTick(undefined, tick);
    const outcome = recordLiveExternal({
      ...identity,
      status,
      code,
      reason: code,
      detail,
      jobCreated: false,
      versionCreated: false,
      versionId: null,
      existingVersionId: null,
      duplicate,
      replay: false,
      stale,
      staleKind,
      backpressure: false,
      cancelled: false,
      jobState: null,
      ticket: null,
      tick: tickNow,
      queuedAtTick: null,
      startedAtTick: null,
      finishedAtTick: tickNow,
      explanationStatus,
      notificationState,
      counterKind,
      cost: { payloadBytes: 0, episodesDecoded: 0, workerBlendCalls: 0, compositionBlendCalls: 0, storeDeriveCalls: 0 },
      timings: null,
    });
    return outcome ?? simpleFailure(code, detail, { stale, duplicate });
  }

  function resolveExplicitOrder(segment, reads) {
    const candidates = [];
    if (isPlainObject(reads) && reads.order !== undefined) candidates.push(reads.order);
    if (segment && segment.order !== undefined) candidates.push(segment.order);
    if (segment && segment.interventionOrder !== undefined) candidates.push(segment.interventionOrder);
    if (candidates.length === 0) return undefined;
    for (const candidate of candidates) {
      if (isNonNegativeSafeInteger(candidate)) return candidate;
      return null;
    }
    return undefined;
  }

  function classifySegment(segment) {
    if (!isPlainObject(segment)) {
      return { skip: false, failed: true, code: LEARNING_REASONS.INVALID_REQUEST, detail: 'Segment must be a plain object' };
    }
    const mode = segment.mode;
    if (mode === 'MANUAL') {
      return {
        skip: true,
        status: PIPELINE_STATUSES.SKIPPED_MANUAL,
        code: LEARNING_REASONS.MANUAL_SEGMENT_NOT_LEARNABLE,
        detail: 'MANUAL segments never learn',
      };
    }
    if (mode === 'AUTO') {
      return {
        skip: true,
        status: PIPELINE_STATUSES.SKIPPED_MANUAL,
        code: LEARNING_REASONS.AUTO_SEGMENT_NOT_LEARNABLE,
        detail: 'AUTO segments never learn',
      };
    }
    if (mode !== 'LEARNING') {
      return { skip: false, failed: true, code: LEARNING_REASONS.MODE_INVALID, detail: 'Segment mode must be LEARNING' };
    }
    if (segment.learningEligible !== true) {
      return {
        skip: true,
        status: PIPELINE_STATUSES.SKIPPED_INELIGIBLE,
        code: LEARNING_REASONS.SEGMENT_INELIGIBLE,
        detail: 'LEARNING segment is not learning eligible',
      };
    }
    if (segment.state !== 'CLOSED') {
      return {
        skip: true,
        status: PIPELINE_STATUSES.SKIPPED_INCOMPLETE,
        code: segment.state === 'INCOMPLETE' ? LEARNING_REASONS.SEGMENT_INCOMPLETE : LEARNING_REASONS.SEGMENT_NOT_CLOSED,
        detail: 'Only CLOSED segments enter the learning pipeline',
      };
    }
    for (const field of ['segmentId', 'sessionId', 'playerId', 'profileId', 'baseVersionId']) {
      if (!isBoundedId(segment[field])) {
        return { skip: false, failed: true, code: LEARNING_REASONS.IDENTITY_INVALID, detail: `${field} is invalid` };
      }
    }
    for (const field of ['learningEpoch', 'worldEpoch']) {
      if (!isNonNegativeSafeInteger(segment[field])) {
        return { skip: false, failed: true, code: LEARNING_REASONS.EPOCH_INVALID, detail: `${field} is invalid` };
      }
    }
    return { skip: false, failed: false };
  }

  function checkLiveStale(segment) {
    if (liveContext.profileId !== segment.profileId) {
      return {
        code: LEARNING_REASONS.STALE_PROFILE,
        staleKind: 'PROFILE',
        detail: `Expected profile ${liveContext.profileId}, got ${segment.profileId}`,
      };
    }
    if (liveContext.playerId !== segment.playerId) {
      return {
        code: LEARNING_REASONS.STALE_PLAYER,
        staleKind: 'PLAYER',
        detail: `Expected player ${liveContext.playerId}, got ${segment.playerId}`,
      };
    }
    if (liveContext.learningEpoch !== segment.learningEpoch) {
      return {
        code: LEARNING_REASONS.STALE_EPOCH,
        staleKind: 'EPOCH',
        detail: `Expected learning epoch ${liveContext.learningEpoch}, got ${segment.learningEpoch}`,
      };
    }
    if (liveContext.baseVersionId !== segment.baseVersionId) {
      return {
        code: LEARNING_REASONS.STALE_BASE,
        staleKind: 'BASE',
        detail: `Expected base version ${liveContext.baseVersionId}, got ${segment.baseVersionId}`,
      };
    }
    if (liveContext.sessionId !== segment.sessionId) {
      return {
        code: LEARNING_REASONS.STALE_SESSION,
        staleKind: 'SESSION',
        detail: `Expected session ${liveContext.sessionId}, got ${segment.sessionId}`,
      };
    }
    if (liveContext.worldEpoch !== segment.worldEpoch) {
      return {
        code: LEARNING_REASONS.STALE_WORLD,
        staleKind: 'WORLD',
        detail: `Expected world epoch ${liveContext.worldEpoch}, got ${segment.worldEpoch}`,
      };
    }
    return null;
  }

  function inspectReads(reads) {
    if (!isPlainObject(reads)) {
      return {
        ok: false,
        code: LEARNING_REASONS.SEGMENT_READS_MISSING,
        detail: 'Closed segment has no materialized reads',
      };
    }
    const evidenceEntries = reads.evidenceEntries === undefined ? [] : reads.evidenceEntries;
    if (!Array.isArray(evidenceEntries)) {
      return {
        ok: false,
        code: LEARNING_REASONS.SEGMENT_READS_INVALID,
        detail: 'evidenceEntries must be an array',
      };
    }
    if (evidenceEntries.length > 1024) {
      return {
        ok: false,
        code: LEARNING_REASONS.SEGMENT_READS_TOO_LARGE,
        detail: 'evidenceEntries exceeds 1024 entries',
      };
    }
    const factsByKey = reads.factsByKey === undefined ? {} : reads.factsByKey;
    if (!isPlainObject(factsByKey)) {
      return {
        ok: false,
        code: LEARNING_REASONS.SEGMENT_READS_INVALID,
        detail: 'factsByKey must be a plain object',
      };
    }
    let totalFacts = 0;
    for (const key of Object.keys(factsByKey)) {
      const list = factsByKey[key];
      if (!Array.isArray(list)) {
        return {
          ok: false,
          code: LEARNING_REASONS.SEGMENT_READS_INVALID,
          detail: `factsByKey.${key} must be an array`,
        };
      }
      if (list.length > LEARNING_LIMITS.maxPayloadEpisodes) {
        return {
          ok: false,
          code: LEARNING_REASONS.SEGMENT_READS_TOO_LARGE,
          detail: `factsByKey.${key} exceeds ${LEARNING_LIMITS.maxPayloadEpisodes} facts`,
        };
      }
      totalFacts += list.length;
    }
    if (totalFacts > 8192) {
      return {
        ok: false,
        code: LEARNING_REASONS.SEGMENT_READS_TOO_LARGE,
        detail: 'Total facts exceed 8192',
      };
    }
    if (reads.denominators !== undefined && !isPlainObject(reads.denominators)) {
      return {
        ok: false,
        code: LEARNING_REASONS.SEGMENT_READS_INVALID,
        detail: 'denominators must be a plain object when provided',
      };
    }
    if (reads.referenceClass !== undefined && !isPlainObject(reads.referenceClass)) {
      return {
        ok: false,
        code: LEARNING_REASONS.SEGMENT_READS_INVALID,
        detail: 'referenceClass must be a plain object when provided',
      };
    }
    if (reads.key !== undefined && !isBoundedId(reads.key)) {
      return {
        ok: false,
        code: LEARNING_REASONS.PARAMETER_UNKNOWN,
        detail: 'reads.key must be a bounded parameter key',
      };
    }
    const explicitOrder = reads.order;
    if (explicitOrder !== undefined && !isNonNegativeSafeInteger(explicitOrder)) {
      return {
        ok: false,
        code: LEARNING_REASONS.IDENTITY_INVALID,
        detail: 'reads.order must be a non-negative safe integer',
      };
    }
    return {
      ok: true,
      evidenceEntries,
      factsByKey,
      key: reads.key ?? null,
      denominators: reads.denominators,
      referenceClass: reads.referenceClass,
    };
  }

  function selectLiveKey(reads, explicitKey) {
    if (explicitKey !== null && explicitKey !== undefined) {
      const definition = getParameter(explicitKey);
      if (definition === null) {
        return {
          ok: false,
          code: LEARNING_REASONS.PARAMETER_UNKNOWN,
          detail: `Unknown parameter ${explicitKey}`,
        };
      }
      if (definition.stage !== 'M' || definition.initialLearningTarget !== true) {
        return {
          ok: false,
          code: LEARNING_REASONS.PARAMETER_NOT_LEARNING_TARGET,
          detail: `Parameter ${explicitKey} is not a V1 learning target`,
        };
      }
      return { ok: true, key: explicitKey };
    }
    const present = new Set();
    for (const key of Object.keys(reads.factsByKey)) {
      const list = reads.factsByKey[key];
      if (!Array.isArray(list) || list.length === 0) continue;
      const definition = getParameter(key);
      if (definition !== null && definition.stage === 'M' && definition.initialLearningTarget === true) {
        present.add(key);
      }
    }
    for (const entry of reads.evidenceEntries) {
      if (!isPlainObject(entry) || typeof entry.key !== 'string') continue;
      const definition = getParameter(entry.key);
      if (definition !== null && definition.stage === 'M' && definition.initialLearningTarget === true) {
        present.add(entry.key);
      }
    }
    for (const key of LIVE_KEY_PRIORITY) {
      if (present.has(key)) return { ok: true, key };
    }
    return { ok: true, key: V1_PARAMETER_KEYS[0] };
  }

  function attemptPublish(profileId, versionId, publishTick) {
    if (activation === null) {
      return {
        commandCreated: false,
        deferred: false,
        noActivation: true,
        published: false,
        code: null,
      };
    }
    let pending = null;
    try {
      pending = activation.getPendingCommand();
    } catch (error) {
      bumpLiveCounter('activationRejected');
      return {
        commandCreated: false,
        deferred: false,
        noActivation: false,
        published: false,
        code: LEARNING_REASONS.ACTIVATION_REJECTED,
        detail: safeDetail(error),
      };
    }
    if (pending !== null && pending !== undefined) {
      if (pending.profileId === profileId && pending.versionId === versionId) {
        return {
          commandCreated: true,
          duplicate: true,
          deferred: false,
          noActivation: false,
          published: false,
          commandId: pending.commandId ?? null,
          activateAtTick: pending.activateAtTick ?? null,
          publishedAtTick: pending.publishedAtTick ?? null,
          status: pending.status ?? 'PENDING',
        };
      }
      return {
        commandCreated: false,
        deferred: true,
        noActivation: false,
        published: false,
        pendingCommandId: pending.commandId ?? null,
        pendingVersionId: pending.versionId ?? null,
        activateAtTick: pending.activateAtTick ?? null,
        reason: LEARNING_REASONS.ACTIVATION_PENDING,
        detail: 'An activation command is already pending for the next common tick',
      };
    }
    const version = store.getVersion(versionId);
    if (!version) {
      bumpLiveCounter('activationRejected');
      bumpLiveCounter('publicationFailures');
      return {
        commandCreated: false,
        deferred: false,
        noActivation: false,
        published: false,
        code: LEARNING_REASONS.BASE_NOT_FOUND,
        detail: `Version ${versionId} was not found in the profile store`,
      };
    }
    bumpLiveCounter('publicationsRequested');
    let result;
    try {
      result = activation.publish({
        profileId,
        versionId,
        version,
        engineVersion,
        origin: PROFILE_ACTIVATION_ORIGINS.LEARNING,
        publishedAtTick: publishTick,
        activateAtTick: publishTick + 1,
        currentTick: publishTick,
        idempotencyKey: `learning:${profileId}:${versionId}`,
      });
    } catch (error) {
      bumpLiveCounter('activationRejected');
      bumpLiveCounter('publicationFailures');
      return {
        commandCreated: false,
        deferred: false,
        noActivation: false,
        published: false,
        code: LEARNING_REASONS.ACTIVATION_REJECTED,
        detail: safeDetail(error),
      };
    }
    if (result && result.ok === true && result.accepted === true && result.command) {
      bumpLiveCounter('activationCommandsCreated');
      return {
        commandCreated: true,
        duplicate: result.duplicate === true,
        deferred: false,
        noActivation: false,
        published: false,
        commandId: result.command.commandId ?? null,
        activateAtTick: result.command.activateAtTick ?? null,
        publishedAtTick: result.command.publishedAtTick ?? null,
        status: result.command.status ?? 'PENDING',
      };
    }
    bumpLiveCounter('activationRejected');
    bumpLiveCounter('publicationFailures');
    const code = result && typeof result.code === 'string' && DOMAIN_REASON_SET.has(result.code)
      ? result.code
      : LEARNING_REASONS.ACTIVATION_REJECTED;
    return {
      commandCreated: false,
      deferred: false,
      noActivation: false,
      published: false,
      code,
      detail: result && typeof result.detail === 'string' ? result.detail : 'Activation publish was rejected',
    };
  }

  function handleVersionComposed(payload) {
    const { version, generation, job, outcomeStatus, tick: composeTick } = payload;
    const versionId = version.versionId;
    const origin = {
      playerId: job.playerId,
      profileId: job.profileId,
      learningEpoch: job.learningEpoch,
      baseVersionId: job.baseVersionId,
      sessionId: job.sessionId,
      worldEpoch: job.worldEpoch,
      mode: job.mode,
      segmentId: job.segmentId,
      order: job.order,
      key: job.key,
      jobKey: job.jobKey,
      generationKey: job.generationKey,
      ticket: job.ticket,
      tick: composeTick,
    };
    rememberVersionOrigin(versionId, origin);
    if (outcomeStatus === PIPELINE_STATUSES.RECOMPOSED) bumpLiveCounter('recomposed');
    else bumpLiveCounter('versionsComposed');
    if (activation === null) {
      return {
        commandCreated: false,
        deferred: false,
        noActivation: true,
        published: false,
        code: null,
        detail: 'No activation controller injected',
      };
    }
    const attempt = attemptPublish(job.profileId, versionId, composeTick);
    if (attempt.deferred) {
      pendingPublication = Object.freeze({
        profileId: job.profileId,
        versionId,
        generationKey: job.generationKey,
        playerId: job.playerId,
        learningEpoch: job.learningEpoch,
        baseVersionId: job.baseVersionId,
        sessionId: job.sessionId,
        worldEpoch: job.worldEpoch,
        segmentId: job.segmentId,
        order: job.order,
        key: job.key,
        jobKey: job.jobKey,
        mode: job.mode,
        deferredAtTick: composeTick,
        pendingCommandId: attempt.pendingCommandId ?? null,
        pendingVersionId: attempt.pendingVersionId ?? null,
        activateAtTick: attempt.activateAtTick ?? null,
        reason: attempt.reason ?? LEARNING_REASONS.ACTIVATION_PENDING,
        commandCreated: false,
        deferred: true,
        published: false,
      });
      bumpLiveCounter('activationDeferred');
    } else if (attempt.commandCreated) {
      pendingPublication = null;
    } else if (attempt.code) {
      bumpLiveCounter('publicationFailures');
    }
    return attempt;
  }

  function buildPublishedNotificationPayload(origin, versionId, activationResult, publishTick) {
    const command = activationResult && activationResult.command ? activationResult.command : null;
    return {
      published: true,
      versionId,
      profileId: origin.profileId,
      applied: true,
      appliedAtTick: activationResult?.appliedAtTick ?? activationResult?.tick ?? publishTick,
      activatedAtTick: activationResult?.activatedAtTick ?? command?.activateAtTick ?? null,
      commandId: command?.commandId ?? null,
      source: 'activation',
    };
  }

  function pushActivationErrorNotification(origin, code, detail, errorTick) {
    if (worker === null || disposed) return null;
    const safeOrigin = origin && isBoundedId(origin.jobKey) && isBoundedId(origin.segmentId)
      && isBoundedId(origin.generationKey)
      ? origin
      : fallbackOriginForVersion('unknown', null);
    const safeCode = typeof code === 'string' && DOMAIN_REASON_SET.has(code) && !ERROR_REASON_FORBIDDEN.has(code)
      ? code
      : LEARNING_REASONS.ACTIVATION_REJECTED;
    try {
      return worker.pushNotification({
        state: NOTIFICATION_STATES.ERROR,
        sessionId: safeOrigin.sessionId,
        worldEpoch: safeOrigin.worldEpoch,
        segmentId: safeOrigin.segmentId,
        jobKey: safeOrigin.jobKey,
        generationKey: safeOrigin.generationKey,
        profileId: safeOrigin.profileId,
        learningEpoch: safeOrigin.learningEpoch,
        mode: safeOrigin.mode ?? 'LEARNING',
        key: safeOrigin.key,
        order: safeOrigin.order,
        code: safeCode,
        reason: safeCode,
        detail: typeof detail === 'string' ? detail : 'Activation failed',
        missingItems: [],
        published: false,
        versionId: null,
      }, errorTick);
    } catch {
      return null;
    }
  }

  function attemptPublishPending(tickNow) {
    if (pendingPublication === null || activation === null) return null;
    let hasPending = null;
    try {
      hasPending = activation.getPendingCommand();
    } catch {
      hasPending = { commandId: null };
    }
    if (hasPending !== null && hasPending !== undefined) return null;
    const target = pendingPublication;
    const attempt = attemptPublish(target.profileId, target.versionId, tickNow);
    if (attempt.deferred) {
      pendingPublication = Object.freeze({
        ...target,
        deferredAtTick: tickNow,
        pendingCommandId: attempt.pendingCommandId ?? null,
        pendingVersionId: attempt.pendingVersionId ?? null,
        activateAtTick: attempt.activateAtTick ?? null,
        reason: attempt.reason ?? LEARNING_REASONS.ACTIVATION_PENDING,
      });
      return attempt;
    }
    pendingPublication = null;
    if (attempt.commandCreated) {
      // Keep the RESULT notification unchanged; PUBLISHED is emitted only
      // when the activation controller reports the command APPLIED.
      return attempt;
    }
    if (attempt.code) {
      bumpLiveCounter('activationRejected');
      bumpLiveCounter('publicationFailures');
      const origin = versionOrigins.get(target.versionId) ?? fallbackOriginForVersion(target.versionId, store.getVersion(target.versionId));
      pushActivationErrorNotification(origin, attempt.code, attempt.detail, tickNow);
    }
    return attempt;
  }

  function advanceTick(options = {}) {
    if (disposed) {
      return deepFreeze({
        ok: false, status: 'DISPOSED', tick, applied: false, published: false,
        publication: null, activeVersionId, context: copyFrozen(liveContext), activation: null,
        pendingPublication: null,
      });
    }
    const tickNow = resolveLiveTick(options, tick);
    advanceInternalTick(tickNow);
    if (worker !== null) worker.observeTick(tickNow);
    let activationResult = null;
    let publicationPayload = null;
    let appliedOrigin = null;
    if (activation !== null) {
      try {
        activationResult = activation.applyAt(tickNow);
      } catch (error) {
        activationResult = deepFreeze({
          ok: false,
          status: 'REJECTED',
          applied: false,
          code: LEARNING_REASONS.ACTIVATION_REJECTED,
          reason: LEARNING_REASONS.ACTIVATION_REJECTED,
          detail: safeDetail(error),
          tick: tickNow,
          command: null,
        });
      }
      if (activationResult && activationResult.status === 'APPLIED' && activationResult.applied === true) {
        const command = activationResult.command ?? null;
        const versionId = command && isBoundedId(command.versionId)
          ? command.versionId
          : (isBoundedId(activationResult.versionId) ? activationResult.versionId : null);
        const profileId = command && isBoundedId(command.profileId)
          ? command.profileId
          : (liveContext.profileId);
        if (versionId !== null) {
          const version = store.getVersion(versionId);
          if (version && version.profileId === profileId) {
            const origin = versionOrigins.get(versionId)
              ?? fallbackOriginForVersion(versionId, version);
            const payload = buildPublishedNotificationPayload(origin, versionId, activationResult, tickNow);
            const event = worker !== null ? worker.pushNotification({
              state: NOTIFICATION_STATES.PUBLISHED,
              sessionId: origin.sessionId,
              worldEpoch: origin.worldEpoch,
              segmentId: origin.segmentId,
              jobKey: origin.jobKey,
              generationKey: origin.generationKey,
              profileId: origin.profileId,
              learningEpoch: origin.learningEpoch,
              mode: origin.mode ?? 'LEARNING',
              key: origin.key,
              order: origin.order,
              published: true,
              versionId,
              candidateVersionId: versionId,
              publication: payload,
              code: null,
              reason: null,
              detail: null,
              missingItems: [],
            }, tickNow) : null;
            if (event !== null) {
              publicationPayload = deepFreeze(payload);
              appliedOrigin = origin;
              bumpLiveCounter('activationsApplied');
              appliedPublicationCount += 1;
              appliedPublications.push(publicationPayload);
              while (appliedPublications.length > 64) appliedPublications.shift();
              lastPublication = publicationPayload;
              if (liveContext.profileId === profileId) {
                activeVersionId = versionId;
                liveContext = normalizeLiveContext({ ...liveContext, baseVersionId: versionId });
              } else {
                activeVersionId = versionId;
              }
              if (typeof options.onActivationApplied === 'function') {
                try { options.onActivationApplied(publicationPayload, activationResult); } catch { /* host callback */ }
              }
            }
          } else {
            bumpLiveCounter('activationRejected');
            bumpLiveCounter('publicationFailures');
            pushActivationErrorNotification(
              fallbackOriginForVersion(versionId, version),
              LEARNING_REASONS.STORE_REJECTED,
              'Applied activation version was not found or belongs to another profile',
              tickNow,
            );
          }
        }
      } else if (activationResult && activationResult.status === 'REJECTED') {
        bumpLiveCounter('activationRejected');
        const command = activationResult.command ?? null;
        const versionId = command && isBoundedId(command.versionId) ? command.versionId : null;
        const origin = versionId !== null
          ? (versionOrigins.get(versionId) ?? fallbackOriginForVersion(versionId, store.getVersion(versionId)))
          : (pendingPublication ? (versionOrigins.get(pendingPublication.versionId) ?? fallbackOriginForVersion(pendingPublication.versionId, null)) : fallbackIdentity());
        pushActivationErrorNotification(
          origin,
          activationResult.code ?? LEARNING_REASONS.ACTIVATION_REJECTED,
          activationResult.detail ?? 'Activation apply was rejected',
          tickNow,
        );
        const failure = deepFreeze({
          tick: tickNow,
          code: activationResult.code ?? LEARNING_REASONS.ACTIVATION_REJECTED,
          detail: activationResult.detail ?? null,
          versionId,
          commandId: command?.commandId ?? null,
        });
        activationFailures.push(failure);
        while (activationFailures.length > 64) activationFailures.shift();
      }
    }
    const pendingAttempt = attemptPublishPending(tickNow);
    return deepFreeze({
      ok: true,
      status: 'TICK',
      tick: tickNow,
      applied: publicationPayload !== null,
      published: publicationPayload !== null,
      publication: publicationPayload,
      publicationVersionId: publicationPayload ? publicationPayload.versionId : null,
      appliedOrigin: appliedOrigin ? copyFrozen(appliedOrigin) : null,
      activeVersionId,
      context: copyFrozen(liveContext),
      activation: activationResult,
      pendingAttempt: pendingAttempt ?? null,
      pendingPublication: pendingPublication ? copyFrozen(pendingPublication) : null,
      nextTick: tickNow + 1,
    });
  }

  function submitClosedSegment(segment, reads, options = {}) {
    if (disposed || worker === null || worker.isDisposed()) {
      return simpleFailure(LEARNING_REASONS.DISPOSED, 'Live learning loop is disposed');
    }
    const callTick = resolveLiveTick(options, tick);
    advanceInternalTick(callTick);
    worker.observeTick(callTick);
    bumpLiveCounter('segmentsSeen');
    const classified = classifySegment(segment);
    const queueKey = isPlainObject(segment) && isBoundedId(segment?.segmentId)
      ? classifyExplicitKey(segment, reads)
      : V1_PARAMETER_KEYS[0];
    const safeOrderForResult = (() => {
      const explicit = isPlainObject(segment) ? resolveExplicitOrder(segment, reads) : undefined;
      return isNonNegativeSafeInteger(explicit) ? explicit : 0;
    })();
    const baseIdentity = isPlainObject(segment) ? buildIdentityForSegment(segment, safeOrderForResult, queueKey) : null;
    if (classified.skip) {
      const status = classified.status;
      if (status === PIPELINE_STATUSES.SKIPPED_MANUAL) bumpLiveCounter('skippedManual');
      else if (status === PIPELINE_STATUSES.SKIPPED_INELIGIBLE) bumpLiveCounter('skippedIneligible');
      else bumpLiveCounter('skippedIncomplete');
      return deepFreeze({
        ok: true,
        status,
        pipelineStatus: status,
        accepted: false,
        code: classified.code,
        reason: classified.code,
        detail: classified.detail,
        jobCreated: false,
        versionCreated: false,
        versionId: null,
        existingVersionId: null,
        published: false,
        ...(baseIdentity ?? fallbackIdentity()),
        tick: callTick,
        explanation: null,
        notification: null,
      });
    }
    if (classified.failed) {
      const outcome = recordLiveFailure(segment, reads, {
        status: PIPELINE_STATUSES.FAILED,
        code: classified.code,
        detail: classified.detail,
        explanationStatus: EXPLANATION_STATUSES.REJECTED,
        notificationState: NOTIFICATION_STATES.REJECTED,
        counterKind: 'failed',
      });
      bumpLiveCounter('failed');
      return outcome;
    }
    if (typeof store.getInterventionVersion === 'function'
      && segment.profileId === liveContext.profileId) {
      const existingVersion = store.getInterventionVersion(segment.profileId, segment.segmentId);
      if (existingVersion) {
        bumpLiveCounter('deduplicated');
        const identity = buildIdentityForSegment(segment, safeOrderForResult, queueKey);
        return deepFreeze({
          version: LEARNING_VERSION,
          schemaVersion: LEARNING_SCHEMA_VERSION,
          units: LEARNING_UNITS,
          tickHz: LEARNING_TICK_HZ,
          fixedDt: LEARNING_FIXED_DT,
          ok: true,
          accepted: true,
          status: PIPELINE_STATUSES.DEDUPLICATED,
          pipelineStatus: PIPELINE_STATUSES.DEDUPLICATED,
          code: null,
          reason: null,
          detail: null,
          jobCreated: false,
          versionCreated: false,
          versionId: existingVersion.versionId,
          existingVersionId: existingVersion.versionId,
          duplicate: true,
          replay: true,
          stale: false,
          staleKind: null,
          backpressure: false,
          cancelled: false,
          published: false,
          ...(identity ?? fallbackIdentity()),
          tick: callTick,
          explanation: null,
          notification: null,
        });
      }
    }
    const stale = checkLiveStale(segment);
    if (stale !== null) {
      bumpLiveCounter('stale');
      const outcome = recordLiveFailure(segment, reads, {
        status: PIPELINE_STATUSES.STALE_JOB,
        code: stale.code,
        detail: stale.detail,
        explanationStatus: EXPLANATION_STATUSES.ERROR,
        notificationState: NOTIFICATION_STATES.INVALIDATED,
        stale: true,
        staleKind: stale.staleKind,
        counterKind: 'stale',
        key: queueKey,
        orderOverride: safeOrderForResult,
      });
      return outcome;
    }
    const submittedKey = `${segment.profileId}\u0000${segment.segmentId}`;
    if (submittedSegments.has(submittedKey)) {
      bumpLiveCounter('duplicateSegments');
      const existing = submittedSegments.get(submittedKey);
      const outcome = recordLiveFailure(segment, reads, {
        status: PIPELINE_STATUSES.FAILED,
        code: LEARNING_REASONS.SEGMENT_DUPLICATE,
        detail: 'Segment already has a queued or pending job',
        explanationStatus: EXPLANATION_STATUSES.REJECTED,
        notificationState: NOTIFICATION_STATES.REJECTED,
        duplicate: true,
        counterKind: 'failed',
        key: queueKey,
        orderOverride: safeOrderForResult,
      });
      return deepFreeze({ ...outcome, existingJobKey: existing?.jobKey ?? null });
    }
    const readInspection = inspectReads(reads);
    if (!readInspection.ok) {
      bumpLiveCounter('preQueueErrors');
      return recordLiveFailure(segment, reads, {
        status: PIPELINE_STATUSES.FAILED,
        code: readInspection.code,
        detail: readInspection.detail,
        explanationStatus: readInspection.code === LEARNING_REASONS.PARAMETER_UNKNOWN
          || readInspection.code === LEARNING_REASONS.PARAMETER_NOT_LEARNING_TARGET
          ? EXPLANATION_STATUSES.REJECTED
          : EXPLANATION_STATUSES.ERROR,
        notificationState: readInspection.code === LEARNING_REASONS.PARAMETER_UNKNOWN
          || readInspection.code === LEARNING_REASONS.PARAMETER_NOT_LEARNING_TARGET
          ? NOTIFICATION_STATES.REJECTED
          : NOTIFICATION_STATES.ERROR,
        counterKind: 'failed',
        key: queueKey,
        orderOverride: safeOrderForResult,
      });
    }
    const explicitOrder = resolveExplicitOrder(segment, reads);
    if (explicitOrder === null) {
      bumpLiveCounter('preQueueErrors');
      return recordLiveFailure(segment, reads, {
        status: PIPELINE_STATUSES.FAILED,
        code: LEARNING_REASONS.IDENTITY_INVALID,
        detail: 'Explicit intervention order must be a non-negative safe integer',
        explanationStatus: EXPLANATION_STATUSES.REJECTED,
        notificationState: NOTIFICATION_STATES.REJECTED,
        counterKind: 'failed',
        key: queueKey,
        orderOverride: 0,
      });
    }
    const keySelection = selectLiveKey(readInspection, readInspection.key);
    if (!keySelection.ok) {
      bumpLiveCounter('preQueueErrors');
      return recordLiveFailure(segment, reads, {
        status: PIPELINE_STATUSES.FAILED,
        code: keySelection.code,
        detail: keySelection.detail,
        explanationStatus: EXPLANATION_STATUSES.REJECTED,
        notificationState: NOTIFICATION_STATES.REJECTED,
        counterKind: 'failed',
        key: readInspection.key ?? queueKey,
        orderOverride: explicitOrder ?? 0,
      });
    }
    const key = keySelection.key;
    const baseVersion = store.getVersion(liveContext.baseVersionId);
    if (!baseVersion) {
      bumpLiveCounter('preQueueErrors');
      return recordLiveFailure(segment, reads, {
        status: PIPELINE_STATUSES.FAILED,
        code: LEARNING_REASONS.BASE_NOT_FOUND,
        detail: `Base version ${liveContext.baseVersionId} was not found`,
        explanationStatus: EXPLANATION_STATUSES.ERROR,
        notificationState: NOTIFICATION_STATES.ERROR,
        counterKind: 'failed',
        key,
        orderOverride: explicitOrder ?? 0,
      });
    }
    if (baseVersion.profileId !== liveContext.profileId) {
      bumpLiveCounter('stale');
      return recordLiveFailure(segment, reads, {
        status: PIPELINE_STATUSES.STALE_JOB,
        code: LEARNING_REASONS.STALE_PROFILE,
        detail: 'Base version belongs to another profile',
        explanationStatus: EXPLANATION_STATUSES.ERROR,
        notificationState: NOTIFICATION_STATES.INVALIDATED,
        stale: true,
        staleKind: 'PROFILE',
        counterKind: 'stale',
        key,
        orderOverride: explicitOrder ?? 0,
      });
    }
    if (baseVersion.engineVersion !== engineVersion) {
      bumpLiveCounter('stale');
      return recordLiveFailure(segment, reads, {
        status: PIPELINE_STATUSES.STALE_JOB,
        code: LEARNING_REASONS.STALE_BASE,
        detail: 'Base version engine version does not match',
        explanationStatus: EXPLANATION_STATUSES.ERROR,
        notificationState: NOTIFICATION_STATES.INVALIDATED,
        stale: true,
        staleKind: 'BASE',
        counterKind: 'stale',
        key,
        orderOverride: explicitOrder ?? 0,
      });
    }
    rememberSegmentCloseTick(segment.segmentId, callTick);
    for (const entry of readInspection.evidenceEntries) {
      try {
        ledger.record(entry);
      } catch {
        // The ledger counts refusals itself; never fabricate evidence.
      }
    }
    const evidence = ledger.getKeyEvidence(key);
    if (evidence === null) {
      bumpLiveCounter('preQueueErrors');
      return recordLiveFailure(segment, reads, {
        status: PIPELINE_STATUSES.FAILED,
        code: LEARNING_REASONS.INVALID_EVIDENCE,
        detail: `Evidence ledger could not project ${key}`,
        explanationStatus: EXPLANATION_STATUSES.ERROR,
        notificationState: NOTIFICATION_STATES.ERROR,
        counterKind: 'failed',
        key,
        orderOverride: explicitOrder ?? 0,
      });
    }
    const facts = Array.isArray(readInspection.factsByKey[key]) ? readInspection.factsByKey[key] : [];
    const estimatorInput = { evidence, facts };
    if (readInspection.denominators !== undefined) estimatorInput.denominators = readInspection.denominators;
    if (readInspection.referenceClass !== undefined) estimatorInput.referenceClass = readInspection.referenceClass;
    const candidate = estimateKey(key, estimatorInput);
    const modelEpisodes = Array.isArray(evidence.episodes) ? evidence.episodes : [];
    const representatives = modelEpisodes.filter((entry) => entry && entry.representative === true);
    const episodes = representatives.map((entry) => {
      const closeTick = segmentCloseTicks.get(entry.segmentId) ?? callTick;
      const ageTicks = Math.max(0, callTick - Math.min(callTick, closeTick));
      return {
        opportunityId: entry.opportunityId,
        occurrence: isNonNegativeSafeInteger(entry.occurrence) ? entry.occurrence : 0,
        observedTicks: isFiniteNumber(entry.observedTicks) ? entry.observedTicks : 0,
        ageTicks,
      };
    });
    const generationKey = deriveGenerationKey({
      profileId: liveContext.profileId,
      learningEpoch: liveContext.learningEpoch,
      baseVersionId: liveContext.baseVersionId,
    });
    const order = explicitOrder !== undefined ? explicitOrder : nextAutoOrder(generationKey);
    const request = {
      playerId: segment.playerId,
      profileId: segment.profileId,
      learningEpoch: segment.learningEpoch,
      baseVersionId: segment.baseVersionId,
      segmentId: segment.segmentId,
      sessionId: segment.sessionId,
      worldEpoch: segment.worldEpoch,
      mode: segment.mode,
      eligible: segment.learningEligible === true,
      order,
      key,
      baseValue: baseVersion.parameters[key],
      evidence,
      episodes,
      candidate,
    };
    const submission = worker.submit(request, { tick: callTick });
    if (submission.status === 'QUEUED') {
      if (explicitOrder === undefined) bumpAutoOrder(generationKey);
      bumpLiveCounter('jobsQueued');
      rememberSubmittedSegment(segment.profileId, segment.segmentId, {
        jobKey: submission.jobKey,
        generationKey: submission.generationKey,
        order: submission.order,
        tick: callTick,
        state: JOB_STATES.QUEUED,
      });
      return deepFreeze({
        ...submission,
        segmentId: segment.segmentId,
        profileId: segment.profileId,
        learningEpoch: segment.learningEpoch,
        baseVersionId: segment.baseVersionId,
        key,
        queued: true,
        jobCreated: true,
        versionCreated: false,
        published: false,
        pipelineStatus: null,
      });
    }
    if (submission.outcome) {
      if (submission.outcome.status === PIPELINE_STATUSES.STALE_JOB) bumpLiveCounter('stale');
      else if (submission.outcome.status === PIPELINE_STATUSES.FAILED) bumpLiveCounter('failed');
      return submission.outcome;
    }
    if (submission.backpressure === true) bumpLiveCounter('backpressure');
    const rejectionCode = submission.code ?? LEARNING_REASONS.INVALID_REQUEST;
    const rejectionIsBackpressure = submission.status === 'BACKPRESSURE';
    const rejectionExplanationStatus = rejectionIsBackpressure
      || rejectionCode === LEARNING_REASONS.ORDER_CONFLICT
      || rejectionCode === LEARNING_REASONS.SEGMENT_DUPLICATE
      || rejectionCode === LEARNING_REASONS.BASE_VALUE_MISMATCH
      || rejectionCode === LEARNING_REASONS.INVALID_CANDIDATE
      || rejectionCode === LEARNING_REASONS.PARAMETER_UNKNOWN
      || rejectionCode === LEARNING_REASONS.PARAMETER_NOT_LEARNING_TARGET
      || rejectionCode === LEARNING_REASONS.PAYLOAD_TOO_LARGE
      || rejectionCode === LEARNING_REASONS.BASE_NOT_FOUND
      ? EXPLANATION_STATUSES.REJECTED
      : EXPLANATION_STATUSES.ERROR;
    const recorded = recordLiveFailure(segment, reads, {
      status: PIPELINE_STATUSES.FAILED,
      code: rejectionCode,
      detail: submission.detail ?? 'Queue admission was rejected',
      explanationStatus: rejectionExplanationStatus,
      notificationState: rejectionExplanationStatus === EXPLANATION_STATUSES.REJECTED
        ? NOTIFICATION_STATES.REJECTED
        : NOTIFICATION_STATES.ERROR,
      duplicate: submission.duplicate === true,
      counterKind: 'failed',
      key,
      orderOverride: order,
    });
    if (rejectionCode === LEARNING_REASONS.SEGMENT_DUPLICATE) bumpLiveCounter('duplicateSegments');
    if (recorded === null) return submission;
    return deepFreeze({
      ...recorded,
      backpressure: submission.backpressure === true || rejectionIsBackpressure,
      submissionStatus: submission.status,
      submissionCode: submission.code ?? null,
    });
  }

  function classifyExplicitKey(segment, reads) {
    if (isPlainObject(reads) && typeof reads.key === 'string') {
      const definition = getParameter(reads.key);
      if (definition !== null && definition.stage === 'M' && definition.initialLearningTarget === true) {
        return reads.key;
      }
    }
    return V1_PARAMETER_KEYS[0];
  }

  function step(options = {}) {
    if (disposed || worker === null) {
      return deepFreeze({ ok: false, status: 'DISPOSED', processed: 0, pending: 0, paused: true, outcome: null });
    }
    const tickNow = resolveLiveTick(options, tick);
    advanceInternalTick(tickNow);
    worker.observeTick(tickNow);
    const result = worker.step({ tick: tickNow });
    if (result.outcome && result.outcome.status === PIPELINE_STATUSES.RECOMPOSED) bumpLiveCounter('recomposed');
    return result;
  }

  function drain(options = {}) {
    if (disposed || worker === null) {
      return deepFreeze({
        ok: false, status: 'DISPOSED', processed: 0, outcomes: Object.freeze([]),
        pending: 0, paused: true,
      });
    }
    const tickNow = resolveLiveTick(options, tick);
    advanceInternalTick(tickNow);
    worker.observeTick(tickNow);
    const maxJobs = isPlainObject(options) && options.maxJobs !== undefined && options.maxJobs !== null
      ? readNonNegativeIntegerOption(options.maxJobs, 'maxJobs', 1, null, Number.POSITIVE_INFINITY)
      : undefined;
    return worker.drain({ tick: tickNow, ...(maxJobs !== undefined ? { maxJobs } : {}) });
  }

  function pause(options = {}) {
    if (disposed || worker === null) {
      return deepFreeze({ ok: false, status: 'DISPOSED', paused: true, cancelledActive: 0, pending: 0 });
    }
    const tickNow = resolveLiveTick(options, tick);
    advanceInternalTick(tickNow);
    worker.observeTick(tickNow);
    return worker.pause({ tick: tickNow, ...(isPlainObject(options) && options.reason !== undefined ? { reason: options.reason } : {}) });
  }

  function resume(options = {}) {
    if (disposed || worker === null) {
      return deepFreeze({ ok: false, status: 'DISPOSED', paused: true, resumed: false, pending: 0 });
    }
    const tickNow = resolveLiveTick(options, tick);
    advanceInternalTick(tickNow);
    worker.observeTick(tickNow);
    return worker.resume({ tick: tickNow });
  }

  function handleProfileChange(nextInput, options = {}) {
    if (disposed || worker === null) {
      return deepFreeze({
        ok: false, status: 'DISPOSED', code: LEARNING_REASONS.DISPOSED,
        cancelled: 0, cancelledJobs: Object.freeze([]), generationKeys: Object.freeze([]),
      });
    }
    const merged = isPlainObject(nextInput) ? { ...liveContext, ...nextInput } : null;
    const nextContext = normalizeLiveContext(merged);
    if (nextContext === null) {
      return deepFreeze({
        ok: false, status: 'REJECTED', code: LEARNING_REASONS.IDENTITY_INVALID,
        reason: LEARNING_REASONS.IDENTITY_INVALID,
        detail: 'Profile change context is invalid',
        cancelled: 0, cancelledJobs: Object.freeze([]), generationKeys: Object.freeze([]),
      });
    }
    const tickNow = resolveLiveTick(options, tick);
    advanceInternalTick(tickNow);
    worker.observeTick(tickNow);
    const same = liveContextEqual(liveContext, nextContext);
    if (same) {
      return deepFreeze({
        ok: true, status: 'UNCHANGED', accepted: false, changed: false,
        context: copyFrozen(liveContext), activeVersionId, tick: tickNow,
        cancelled: 0, cancelledJobs: Object.freeze([]), generationKeys: Object.freeze([]),
      });
    }
    const previousContext = liveContext;
    const reason = isPlainObject(options) && typeof options.reason === 'string' && DOMAIN_REASON_SET.has(options.reason)
      ? options.reason
      : LEARNING_REASONS.CANCELLED_BY_PROFILE_CHANGE;
    const cancelResult = worker.cancelGeneration({
      profileId: previousContext.profileId,
      playerId: previousContext.playerId,
      learningEpoch: previousContext.learningEpoch,
      baseVersionId: previousContext.baseVersionId,
      reason,
    }, { tick: tickNow });
    if (pendingPublication !== null) {
      pendingPublication = null;
    }
    liveContext = nextContext;
    if (isPlainObject(nextInput) && nextInput.activeVersionId !== undefined) {
      if (!isBoundedId(nextInput.activeVersionId)) {
        return deepFreeze({
          ok: false, status: 'REJECTED', code: LEARNING_REASONS.IDENTITY_INVALID,
          cancelled: cancelResult.cancelled, cancelledJobs: cancelResult.cancelledJobs,
          generationKeys: cancelResult.generationKeys, tick: tickNow,
        });
      }
      activeVersionId = nextInput.activeVersionId;
    } else if (previousContext.profileId !== nextContext.profileId
      || previousContext.learningEpoch !== nextContext.learningEpoch) {
      activeVersionId = nextContext.baseVersionId;
    }
    return deepFreeze({
      ok: true,
      status: 'UPDATED',
      accepted: true,
      changed: true,
      previousContext: copyFrozen(previousContext),
      context: copyFrozen(liveContext),
      activeVersionId,
      tick: tickNow,
      cancelled: cancelResult.cancelled,
      cancelledJobs: cancelResult.cancelledJobs,
      generationKeys: cancelResult.generationKeys,
      reason,
      pendingPublication: null,
    });
  }

  function cancelGeneration(identity, options = {}) {
    if (disposed || worker === null) {
      return deepFreeze({
        ok: false, status: 'DISPOSED', cancelled: 0,
        cancelledJobs: Object.freeze([]), generationKeys: Object.freeze([]),
      });
    }
    const tickNow = resolveLiveTick(options, tick);
    advanceInternalTick(tickNow);
    worker.observeTick(tickNow);
    const result = worker.cancelGeneration(identity, { ...(isPlainObject(options) ? options : {}), tick: tickNow });
    if (pendingPublication !== null) {
      const id = isPlainObject(identity) ? identity : {};
      const matchesPending = (id.profileId === undefined || pendingPublication.profileId === id.profileId)
        && (id.learningEpoch === undefined || pendingPublication.learningEpoch === id.learningEpoch)
        && (id.baseVersionId === undefined || pendingPublication.baseVersionId === id.baseVersionId);
      if (matchesPending) pendingPublication = null;
    }
    return result;
  }

  function resetSession(options = {}) {
    if (disposed || worker === null) {
      return deepFreeze({
        ok: false, status: 'DISPOSED', reset: false, cancelled: 0,
        cancelledJobs: Object.freeze([]), pending: 0, running: 0,
      });
    }
    const tickNow = resolveLiveTick(options, tick);
    advanceInternalTick(tickNow);
    worker.observeTick(tickNow);
    const nextSessionId = isPlainObject(options) && isBoundedId(options.sessionId)
      ? options.sessionId
      : liveContext.sessionId;
    const nextWorldEpoch = isPlainObject(options) && isNonNegativeSafeInteger(options.worldEpoch)
      ? options.worldEpoch
      : liveContext.worldEpoch;
    const nextPlayerId = isPlainObject(options) && isBoundedId(options.playerId)
      ? options.playerId
      : liveContext.playerId;
    const reason = isPlainObject(options) && typeof options.reason === 'string' && DOMAIN_REASON_SET.has(options.reason)
      ? options.reason
      : LEARNING_REASONS.SESSION_RESET;
    const result = worker.resetSession({
      sessionId: nextSessionId,
      worldEpoch: nextWorldEpoch,
      playerId: nextPlayerId,
      reason,
      tick: tickNow,
    });
    liveContext = normalizeLiveContext({
      ...liveContext,
      sessionId: nextSessionId,
      worldEpoch: nextWorldEpoch,
      playerId: nextPlayerId,
    });
    pendingPublication = null;
    submittedSegments.clear();
    submittedSegmentOrder.length = 0;
    autoOrderByGeneration.clear();
    return deepFreeze({
      ...result,
      ok: true,
      status: 'RESET',
      reset: true,
      pending: 0,
      running: 0,
      tick: tickNow,
      context: copyFrozen(liveContext),
      activeVersionId,
      reason,
    });
  }

  function observeTick(tickInput) {
    const tickNow = resolveLiveTick(tickInput, tick);
    advanceInternalTick(tickNow);
    if (worker !== null) worker.observeTick(tickNow);
    return tick;
  }

  function getContext() {
    return copyFrozen(liveContext);
  }

  function getState() {
    const poised = worker ? worker.stats() : null;
    return deepFreeze({
      version: LEARNING_VERSION,
      tick,
      context: copyFrozen(liveContext),
      activeVersionId,
      pendingPublication: pendingPublication ? copyFrozen(pendingPublication) : null,
      lastPublication: lastPublication ? copyFrozen(lastPublication) : null,
      paused: poised ? poised.paused : false,
      disposed,
      pending: poised ? poised.pending : 0,
      running: poised ? poised.running : 0,
      queuedBytes: poised ? poised.queuedBytes : 0,
      appliedPublications: appliedPublicationCount,
      activationFailures: activationFailures.length,
    });
  }

  function getActiveVersionId() {
    return activeVersionId;
  }

  function getPendingPublication() {
    return pendingPublication ? copyFrozen(pendingPublication) : null;
  }

  function getLastPublication() {
    return lastPublication ? copyFrozen(lastPublication) : null;
  }

  function stats() {
    const base = worker ? worker.stats() : deepFreeze({});
    return deepFreeze({
      ...base,
      version: LEARNING_VERSION,
      schemaVersion: LEARNING_SCHEMA_VERSION,
      units: LEARNING_UNITS,
      tickHz: LEARNING_TICK_HZ,
      fixedDt: LEARNING_FIXED_DT,
      engineVersion,
      disposed,
      tick,
      context: copyFrozen(liveContext),
      currentContext: copyFrozen(liveContext),
      activeVersionId,
      pendingPublication: pendingPublication ? copyFrozen(pendingPublication) : null,
      lastPublication: lastPublication ? copyFrozen(lastPublication) : null,
      appliedPublications: appliedPublicationCount,
      activationFailures: deepFreeze(activationFailures.map((entry) => copyFrozen(entry))),
      liveCounters: Object.freeze({ ...liveCounters }),
      submittedSegments: submittedSegments.size,
      ledger: ledger.stats(),
    });
  }

  function dispose() {
    if (disposed) {
      return deepFreeze({
        ok: true, status: 'DISPOSED', disposed: true, alreadyDisposed: true,
        worker: null,
      });
    }
    const workerResult = worker ? worker.dispose() : null;
    pendingPublication = null;
    submittedSegments.clear();
    submittedSegmentOrder.length = 0;
    autoOrderByGeneration.clear();
    disposed = true;
    return deepFreeze({
      ok: true,
      status: 'DISPOSED',
      disposed: true,
      alreadyDisposed: false,
      worker: workerResult,
    });
  }

  const getLiveNotifications = (tickArg) => {
    if (worker !== null) return worker.getVisibleNotifications(tickArg);
    if (tickArg !== undefined && tickArg !== null) {
      try { return notificationFeed.list(resolveTickArg(tickArg, tick)); } catch { return notificationFeed.list(); }
    }
    return notificationFeed.list();
  };

  worker = createLearningWorker({
    store,
    engineVersion,
    limits: options.limits,
    maxPending: options.maxPending,
    maxQueueBytes: options.maxQueueBytes,
    maxProposalsPerEpoch: options.maxProposalsPerEpoch,
    maxPayloadEpisodes: options.maxPayloadEpisodes,
    maxPayloadBytes: options.maxPayloadBytes,
    maxHistory: options.maxHistory,
    maxExplanations: options.maxExplanations,
    autoDispatch: options.autoDispatch,
    scheduleMicrotask: options.scheduleMicrotask,
    governor: options.governor,
    notificationFeed,
    initialTick: tick,
    getContext: () => liveContext,
    onVersionComposed: handleVersionComposed,
  });

  return Object.freeze({
    version: LEARNING_VERSION,
    engineVersion,
    worker,
    ledger,
    activation,
    submitClosedSegment,
    offerClosedSegment: submitClosedSegment,
    step,
    drain,
    advanceTick,
    observeTick,
    pause,
    resume,
    handleProfileChange,
    cancelGeneration,
    resetSession,
    getContext,
    getState,
    getActiveVersionId,
    getPendingPublication,
    getLastPublication,
    getJob: (jobKey) => (worker ? worker.getJob(jobKey) : null),
    listJobs: () => (worker ? worker.listJobs() : Object.freeze([])),
    listQueued: () => (worker ? worker.listQueued() : Object.freeze([])),
    getActiveJob: () => (worker ? worker.getActiveJob() : null),
    listOutcomes: () => (worker ? worker.listOutcomes() : Object.freeze([])),
    getLastOutcome: () => (worker ? worker.getLastOutcome() : null),
    listExplanations: () => (worker ? worker.listExplanations() : Object.freeze([])),
    getLastExplanation: () => (worker ? worker.getLastExplanation() : null),
    listNotifications: getLiveNotifications,
    getNotifications: getLiveNotifications,
    getVisibleNotifications: getLiveNotifications,
    stats,
    getStats: stats,
    dispose,
    isDisposed: () => disposed,
  });
}
