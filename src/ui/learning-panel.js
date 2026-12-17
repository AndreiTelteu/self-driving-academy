/**
 * Learning/profile UI (PBI 346): explanation/profile-history panel, transient
 * notification view, manual tuning sliders and restore/new-profile/style-reset
 * controls over the shared PBI 336 panel host.
 *
 * Responsibility: project real read models from the immutable profile store,
 * learning loop snapshots, notification feed and MANUAL_TUNING draft
 * controller; render native accessible controls; send every mutation through
 * panel intents backed by the real PBI 296/297/298 domain paths.
 * Invariants: no `window`/`document` listeners and no globals; closed panel
 * does zero reads/renders; notifications render only received validated events
 * and never upgrade a candidate to published without a real APPLIED activation
 * payload; sliders never create evidence/XP; restore/new/reset/apply use the
 * learning-epoch barrier with explicit confirmation and real refusal codes;
 * writes are bounded (10 Hz panel refresh, throttled notification DOM writes);
 * no wall clock, timers or randomness.
 * Contract: createLearningUiService({ store, barrier, activation, loop,
 *   manualTuning, getTick, activationBinding?, suggestNewProfileId? }) ->
 *   service; createLearningPanel({ host, service }) -> panel wrapper;
 * createLearningNotificationView({ document?, parent?, learning|source|feed,
 *   getCurrentContext?, refreshTicks? }) -> notification view;
 * createProfileActivationRouter({ engineVersion, registry, initialProfileId,
 *   initialVersionId, initialTick?, createController? }) -> activation port.
 * Exports: constants, pure projection helpers, router, service, panel and
 * notification view factories.
 */
import {
  PARAMETER_ENTRIES,
  V1_PARAMETER_KEYS,
  getParameter,
  getParameterSupport,
} from '../sim/parameters.js';
import {
  PROFILE_REASONS,
  PROFILE_BARRIER_PATHS,
  createActivationController,
  createProfileBarrier,
} from '../sim/profiles.js';
import {
  NOTIFICATION_LABELS,
  NOTIFICATION_SYMBOLS,
  NOTIFICATION_STATES,
  deriveGenerationKey,
  validateNotificationEvent,
} from '../sim/learning.js';
import {
  MANUAL_TUNING_STATUSES,
  validateManualTuningValue,
} from '../sim/manual-tuning.js';

export const LEARNING_PANEL_ID = 'learning';
/** Free base command key (not colliding with driving, mode, settings or fleet keys). */
export const LEARNING_PANEL_HOTKEY = 'F2';
export const LEARNING_NOTIFICATION_CONTAINER_ID = 'learning-notifications';
export const LEARNING_UI_TICK_HZ = 120;
export const LEARNING_UI_REFRESH_HZ = 10;
export const LEARNING_UI_REFRESH_TICKS = 12;
export const LEARNING_UI_MAX_NOTIFICATIONS = 3;
export const LEARNING_UI_EXPLANATION_DISPLAY_LIMIT = 16;
export const NO_NEW_VERSION_TEXT = 'No new version — evidence does not justify a change';
export const LEARNING_UI_CODES = Object.freeze({
  INVALID_TICK: 'INVALID_TICK',
  INVALID_RESPONSE: 'INVALID_RESPONSE',
  READ_FAILED: 'READ_FAILED',
  READ_MODEL_UNAVAILABLE: 'READ_MODEL_UNAVAILABLE',
  SKIPPED_UNCHANGED: 'SKIPPED_UNCHANGED',
  SKIPPED_THROTTLED: 'SKIPPED_THROTTLED',
  UPDATED: 'UPDATED',
  DISPOSED: 'DISPOSED',
  EMPTY: 'EMPTY',
  PROFILE_PENDING: 'PENDING',
  PROFILE_COMMITTED: 'COMMITTED',
  PROFILE_INITIAL_ACTIVATION: 'INITIAL_ACTIVATION',
  PROFILE_ALREADY_ACTIVE: 'ALREADY_ACTIVE',
  PROFILE_SAME_TARGET: 'SAME_TARGET',
  MANUAL_PENDING: 'PENDING',
  MANUAL_APPLIED: 'APPLIED',
  MANUAL_CANCELLED: 'CANCELLED',
  MANUAL_DRAFT: 'DRAFT',
});
const EXPLANATION_STATUS_SET = new Set([
  'CHANGED',
  'NO_CHANGE',
  'INSUFFICIENT_EVIDENCE',
  'REJECTED',
  'ERROR',
]);
const NOTIFICATION_STATE_SET = new Set(Object.values(NOTIFICATION_STATES));
const V1_KEY_ORDER = new Map(V1_PARAMETER_KEYS.map((key, index) => [key, index]));
const PARAMETER_INDEX = new Map(PARAMETER_ENTRIES.map((entry, index) => [entry.key, index]));

/* -------------------------------------------------------------------------- */
/* Generic deterministic helpers                                              */
/* -------------------------------------------------------------------------- */

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function copyArray(value) {
  return Array.isArray(value) ? [...value] : [];
}

function freezeDeep(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value) || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) freezeDeep(item, seen);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) freezeDeep(value[key], seen);
  return Object.freeze(value);
}

function freezeOutcome(value) {
  return freezeDeep(value);
}

function normalizedZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function compareByCatalogOrder(left, right) {
  const leftIndex = PARAMETER_INDEX.has(left) ? PARAMETER_INDEX.get(left) : Number.MAX_SAFE_INTEGER;
  const rightIndex = PARAMETER_INDEX.has(right) ? PARAMETER_INDEX.get(right) : Number.MAX_SAFE_INTEGER;
  if (leftIndex !== rightIndex) return leftIndex - rightIndex;
  return compareCodeUnits(left, right);
}

function compareV1Order(left, right) {
  const leftIndex = V1_KEY_ORDER.has(left) ? V1_KEY_ORDER.get(left) : Number.MAX_SAFE_INTEGER;
  const rightIndex = V1_KEY_ORDER.has(right) ? V1_KEY_ORDER.get(right) : Number.MAX_SAFE_INTEGER;
  if (leftIndex !== rightIndex) return leftIndex - rightIndex;
  return compareCodeUnits(left, right);
}

function errorDetails(error) {
  if (error && typeof error === 'object') {
    return {
      code: typeof error.code === 'string' && error.code ? error.code : null,
      reason: typeof error.reason === 'string' && error.reason ? error.reason : null,
      message: typeof error.message === 'string' && error.message ? error.message : String(error),
    };
  }
  return { code: null, reason: null, message: String(error) };
}

/* -------------------------------------------------------------------------- */
/* Display formatting                                                         */
/* -------------------------------------------------------------------------- */

export function formatDisplayNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'null';
  if (Object.is(value, -0)) return '0';
  const rounded = Math.round(value * 10000) / 10000;
  return String(normalizedZero(rounded));
}

export function formatUnitValue(value, unit) {
  if (value === null || value === undefined) return 'null';
  const text = formatDisplayNumber(value);
  if (!unit || unit === 'probability') return text;
  return `${text} ${unit}`;
}

export function formatDelta(delta, unit) {
  if (typeof delta !== 'number' || !Number.isFinite(delta)) return 'null';
  const unitSuffix = unit && unit !== 'probability' ? ` ${unit}` : '';
  const normalized = Math.round(delta * 10000) / 10000;
  if (Object.is(normalized, -0) || Math.abs(normalized) < 1e-9) return `0${unitSuffix}`;
  const sign = normalized > 0 ? '+' : '-';
  return `${sign}${formatDisplayNumber(Math.abs(normalized))}${unitSuffix}`;
}

export function sliderStepForDefinition(definition) {
  if (!definition || definition.stage !== 'M') return 0.1;
  if (definition.unit === 'probability') return 0.01;
  const span = definition.max - definition.min;
  if (span <= 4) return 0.05;
  if (definition.unit === 's' && definition.max >= 20) return 0.5;
  return 0.1;
}

/* -------------------------------------------------------------------------- */
/* Explanation projections (PBI 297 snapshots -> UI frame)                    */
/* -------------------------------------------------------------------------- */

function explanationIsStale(explanation, options = {}) {
  if (explanation.stale === true) return true;
  if (explanation.pipelineStatus === 'STALE_JOB') return true;
  const context = options.currentContext;
  if (isPlainObject(context)) {
    if (typeof context.profileId === 'string' && explanation.profileId !== context.profileId) return true;
    if (isNonNegativeSafeInteger(context.learningEpoch) && explanation.learningEpoch !== context.learningEpoch) return true;
    if (typeof context.sessionId === 'string' && explanation.sessionId !== context.sessionId) return true;
    if (isNonNegativeSafeInteger(context.worldEpoch) && explanation.worldEpoch !== context.worldEpoch) return true;
  }
  if (typeof options.currentJobKey === 'string' && explanation.jobKey !== options.currentJobKey) return true;
  if (Array.isArray(options.currentJobKeys) && !options.currentJobKeys.includes(explanation.jobKey)) return true;
  return options.forceStale === true;
}

function projectExplanationChange(change) {
  const previousValue = change.previousValue;
  const nextValue = change.nextValue;
  const unit = typeof change.unit === 'string' ? change.unit : '';
  const delta = isFiniteNumber(change.delta) ? change.delta : nextValue - previousValue;
  const contexts = copyArray(change.contexts);
  const sourceSegments = copyArray(change.sourceSegments);
  return Object.freeze({
    key: change.key,
    unit,
    previousValue,
    nextValue,
    oldValue: previousValue,
    newValue: nextValue,
    delta: normalizedZero(delta),
    previousText: formatUnitValue(previousValue, unit),
    nextText: formatUnitValue(nextValue, unit),
    deltaText: formatDelta(delta, unit),
    evidenceCount: change.evidenceCount,
    contexts: Object.freeze(contexts),
    quality: change.quality,
    uncertainty: change.uncertainty,
    confidence: change.confidence,
    confidenceLevel: change.confidenceLevel ?? null,
    sourceSegments: Object.freeze(sourceSegments),
    reason: change.reason,
    text: `${change.key}: ${formatUnitValue(previousValue, unit)} → ${formatUnitValue(nextValue, unit)}`
      + ` (${formatDelta(delta, unit)}; ${change.evidenceCount} episode${change.evidenceCount === 1 ? '' : 's'};`
      + ` contexts ${contexts.length ? contexts.join(', ') : 'NO_CONTEXT'}; quality ${change.quality};`
      + ` uncertainty ${change.uncertainty}; confidence ${change.confidence}`
      + `${change.confidenceLevel ? `/${change.confidenceLevel}` : ''}`
      + `${sourceSegments.length ? `; segments ${sourceSegments.join(', ')}` : ''}; reason ${change.reason})`,
  });
}

function explanationNoVersionText(status, noChangeReason, missingContexts, reason, detail, stale) {
  if (status === 'NO_CHANGE' || status === 'INSUFFICIENT_EVIDENCE') {
    const parts = [NO_NEW_VERSION_TEXT];
    if (status === 'NO_CHANGE' && noChangeReason) parts.push(noChangeReason);
    if (status === 'INSUFFICIENT_EVIDENCE' && reason) parts.push(reason);
    if (missingContexts.length) parts.push(`missing: ${missingContexts.join(', ')}`);
    return parts.join(' — ');
  }
  if (status === 'REJECTED' || status === 'ERROR') {
    const reasonText = reason ?? (stale ? 'STALE_JOB' : 'ERROR');
    return `No new version — ${reasonText}${detail ? `: ${detail}` : ''}${stale ? ' (STALE_JOB)' : ''}`;
  }
  return null;
}

/**
 * Project one persistent explanation snapshot into a frozen display row.
 * Malformed snapshots are rejected with `INVALID_EXPLANATION`; a stale or
 * foreign job is shown as `ERROR`/`STALE_JOB`, never replacing the current
 * result and never inventing a version id or published flag.
 */
export function projectExplanation(explanation, options = {}) {
  if (!isPlainObject(explanation)) {
    return Object.freeze({
      ok: false,
      rejected: true,
      code: 'INVALID_EXPLANATION',
      reason: 'INVALID_EXPLANATION',
      error: 'Explanation snapshot must be a plain object',
    });
  }
  const statusRaw = explanation.status;
  if (typeof statusRaw !== 'string' || !EXPLANATION_STATUS_SET.has(statusRaw)) {
    return Object.freeze({
      ok: false,
      rejected: true,
      code: 'INVALID_EXPLANATION',
      reason: 'INVALID_EXPLANATION',
      error: 'Explanation status is not a closed status',
    });
  }
  if (!Array.isArray(explanation.changes)) {
    return Object.freeze({
      ok: false,
      rejected: true,
      code: 'INVALID_EXPLANATION',
      reason: 'INVALID_EXPLANATION',
      error: 'Explanation changes must be an array',
    });
  }
  const missingContextsRaw = Array.isArray(explanation.missingContexts) ? explanation.missingContexts : [];
  if (missingContextsRaw.some((item) => typeof item !== 'string')) {
    return Object.freeze({
      ok: false,
      rejected: true,
      code: 'INVALID_EXPLANATION',
      reason: 'INVALID_EXPLANATION',
      error: 'Explanation missingContexts must contain strings',
    });
  }
  const stale = explanationIsStale(explanation, options);
  const status = stale ? 'ERROR' : statusRaw;
  const originalReason = typeof explanation.reason === 'string' ? explanation.reason : null;
  const reason = stale ? 'STALE_JOB' : originalReason;
  const detail = typeof explanation.detail === 'string' ? explanation.detail : null;
  const noChangeReason = typeof explanation.noChangeReason === 'string' ? explanation.noChangeReason : null;
  const versionId = !stale && status === 'CHANGED' && typeof explanation.versionId === 'string'
    ? explanation.versionId
    : null;
  const missingContexts = Object.freeze([...missingContextsRaw]);
  const changesRaw = status === 'CHANGED' && !stale ? explanation.changes : [];
  if (status === 'CHANGED' && !stale) {
    if (versionId === null || changesRaw.length === 0) {
      return Object.freeze({
        ok: false,
        rejected: true,
        code: 'INVALID_EXPLANATION',
        reason: 'INVALID_EXPLANATION',
        error: 'CHANGED explanation requires a real versionId and changes',
      });
    }
  } else if (changesRaw.length !== 0 && !stale) {
    return Object.freeze({
      ok: false,
      rejected: true,
      code: 'INVALID_EXPLANATION',
      reason: 'INVALID_EXPLANATION',
      error: 'Non-CHANGED explanation cannot carry changes',
    });
  }
  const changes = [];
  for (const change of changesRaw) {
    if (!isPlainObject(change) || typeof change.key !== 'string' || !isFiniteNumber(change.previousValue)
      || !isFiniteNumber(change.nextValue) || !isFiniteNumber(change.evidenceCount)
      || !Array.isArray(change.contexts) || !Array.isArray(change.sourceSegments)
      || typeof change.reason !== 'string' || typeof change.confidence !== 'string') {
      return Object.freeze({
        ok: false,
        rejected: true,
        code: 'INVALID_EXPLANATION',
        reason: 'INVALID_EXPLANATION',
        error: 'Malformed explanation change row',
      });
    }
    changes.push(projectExplanationChange(change));
  }
  const noVersionText = explanationNoVersionText(status, noChangeReason, missingContexts, reason, detail, stale);
  const summaryText = status === 'CHANGED'
    ? `Changed ${changes.length} key${changes.length === 1 ? '' : 's'} — version ${versionId}: ${changes.map((change) => change.text).join(' | ')}`
    : (noVersionText ?? NO_NEW_VERSION_TEXT);
  return freezeOutcome({
    ok: true,
    rejected: false,
    status,
    originalStatus: statusRaw,
    pipelineStatus: stale ? 'STALE_JOB' : (explanation.pipelineStatus ?? null),
    stale,
    duplicate: explanation.duplicate === true,
    published: false,
    versionId,
    changes: Object.freeze(changes),
    missingContexts,
    noChangeReason: stale ? null : noChangeReason,
    reason,
    originalReason,
    detail,
    noNewVersionText: explanationNoVersionText(status, noChangeReason, missingContexts, reason, detail, stale),
    summaryText,
    signature: typeof explanation.signature === 'string' ? explanation.signature : null,
    sessionId: explanation.sessionId ?? null,
    worldEpoch: isNonNegativeSafeInteger(explanation.worldEpoch) ? explanation.worldEpoch : null,
    tick: isNonNegativeSafeInteger(explanation.tick) ? explanation.tick : null,
    segmentId: explanation.segmentId ?? null,
    jobKey: explanation.jobKey ?? null,
    generationKey: explanation.generationKey ?? null,
    profileId: explanation.profileId ?? null,
    learningEpoch: isNonNegativeSafeInteger(explanation.learningEpoch) ? explanation.learningEpoch : null,
    mode: explanation.mode ?? null,
    order: isNonNegativeSafeInteger(explanation.order) ? explanation.order : null,
  });
}

function compareExplanationOrder(left, right) {
  const leftOrder = left.order ?? Number.MAX_SAFE_INTEGER;
  const rightOrder = right.order ?? Number.MAX_SAFE_INTEGER;
  if (leftOrder !== rightOrder) return leftOrder - rightOrder;
  const leftTick = left.tick ?? Number.MAX_SAFE_INTEGER;
  const rightTick = right.tick ?? Number.MAX_SAFE_INTEGER;
  if (leftTick !== rightTick) return leftTick - rightTick;
  return compareCodeUnits(String(left.jobKey ?? ''), String(right.jobKey ?? ''));
}

function compareTimelineNewestFirst(left, right) {
  const leftTick = left.tick ?? -1;
  const rightTick = right.tick ?? -1;
  if (leftTick !== rightTick) return rightTick - leftTick;
  const leftOrder = left.order ?? -1;
  const rightOrder = right.order ?? -1;
  if (leftOrder !== rightOrder) return rightOrder - leftOrder;
  return compareCodeUnits(String(right.jobKey ?? ''), String(left.jobKey ?? ''));
}

/**
 * Aggregate explanation snapshots from one generation into the epoch frame.
 * Results of the same generation combine by key in deterministic order; the
 * displayed version is the head's (highest order) composition; one failed job
 * fails the whole frame with no partial success; foreign/stale/late jobs
 * become `ERROR`/`STALE_JOB` and never replace the current result. The timeline
 * keeps every valid row newest-first for display without inventing versions.
 */
export function aggregateExplanationFrame(explanations, options = {}) {
  const list = Array.isArray(explanations) ? explanations : [];
  const projected = [];
  let rejectedCount = 0;
  for (const raw of list) {
    const row = projectExplanation(raw, options);
    if (!row.ok) {
      rejectedCount += 1;
      continue;
    }
    projected.push(row);
  }
  const context = isPlainObject(options.currentContext) ? options.currentContext : null;
  function cycleKeyOf(row) {
    return `${row.profileId ?? ''}\u0000${row.learningEpoch ?? ''}\u0000${row.sessionId ?? ''}\u0000${row.worldEpoch ?? ''}`;
  }
  let targetCycle = null;
  if (context && typeof context.profileId === 'string' && isNonNegativeSafeInteger(context.learningEpoch)
    && typeof context.sessionId === 'string' && isNonNegativeSafeInteger(context.worldEpoch)) {
    targetCycle = `${context.profileId}\u0000${context.learningEpoch}\u0000${context.sessionId}\u0000${context.worldEpoch}`;
  } else {
    const newestNonStale = [...projected].filter((row) => !row.stale).sort(compareTimelineNewestFirst)[0] ?? null;
    if (newestNonStale) targetCycle = cycleKeyOf(newestNonStale);
  }
  let frameGenerationKey = context && typeof context.profileId === 'string'
    && isNonNegativeSafeInteger(context.learningEpoch) && typeof context.baseVersionId === 'string'
    ? deriveGenerationKey({
      profileId: context.profileId,
      learningEpoch: context.learningEpoch,
      baseVersionId: context.baseVersionId,
    })
    : null;
  const staleCount = projected.filter((row) => row.stale).length;
  const frameRows = projected.filter((row) => !row.stale
    && (targetCycle === null || cycleKeyOf(row) === targetCycle));
  const frameRowsSorted = [...frameRows].sort(compareExplanationOrder);
  const timeline = [...projected].sort(compareTimelineNewestFirst);
  if (frameRowsSorted.length === 0) {
    return freezeOutcome({
      ok: true,
      hasExplanations: projected.length > 0,
      status: 'EMPTY',
      pipelineStatus: null,
      versionId: null,
      changes: Object.freeze([]),
      missingContexts: Object.freeze([]),
      noChangeReason: null,
      reason: null,
      detail: null,
      failed: false,
      stale: staleCount > 0,
      headJobKey: null,
      headOrder: null,
      generationKey: frameGenerationKey,
      noNewVersionText: null,
      summaryText: '',
      timeline: Object.freeze(timeline),
      total: list.length,
      validCount: projected.length,
      rejectedCount,
      staleCount,
    });
  }
  const failing = frameRowsSorted.find((row) => row.status === 'ERROR' || row.status === 'REJECTED');
  if (failing) {
    const failedReason = failing.stale ? 'STALE_JOB' : failing.reason ?? failing.status;
    const failedDetail = failing.detail ?? null;
    const noNewVersionText = `No new version — ${failedReason}${failedDetail ? `: ${failedDetail}` : ''}`
      + `${failing.stale ? ' (STALE_JOB)' : ''}`;
    return freezeOutcome({
      ok: true,
      hasExplanations: true,
      status: 'ERROR',
      pipelineStatus: failing.pipelineStatus ?? (failing.stale ? 'STALE_JOB' : 'FAILED'),
      versionId: null,
      changes: Object.freeze([]),
      missingContexts: Object.freeze([...failing.missingContexts]),
      noChangeReason: null,
      reason: failedReason,
      detail: failedDetail,
      failed: true,
      stale: failing.stale,
      headJobKey: frameRowsSorted[frameRowsSorted.length - 1].jobKey,
      headOrder: frameRowsSorted[frameRowsSorted.length - 1].order,
      generationKey: frameRowsSorted[frameRowsSorted.length - 1].generationKey ?? frameGenerationKey,
      noNewVersionText,
      summaryText: noNewVersionText,
      timeline: Object.freeze(timeline),
      total: list.length,
      validCount: projected.length,
      rejectedCount,
      staleCount,
    });
  }
  const head = frameRowsSorted[frameRowsSorted.length - 1];
  const status = head.status;
  let versionId = null;
  let changes = [];
  if (status === 'CHANGED') {
    versionId = head.versionId;
    const byKey = new Map();
    for (const row of frameRowsSorted) {
      if (row.status !== 'CHANGED') continue;
      for (const change of row.changes) byKey.set(change.key, change);
    }
    changes = [...byKey.keys()].sort(compareCodeUnits).map((key) => byKey.get(key));
  }
  const missingSet = [];
  for (const row of frameRowsSorted) {
    for (const item of row.missingContexts) {
      if (!missingSet.includes(item)) missingSet.push(item);
    }
  }
  const missingContexts = Object.freeze(missingSet);
  const noNewVersionText = status === 'CHANGED'
    ? null
    : explanationNoVersionText(status, head.noChangeReason, missingContexts, head.reason, head.detail, head.stale);
  const summaryText = status === 'CHANGED'
    ? `Epoch head ${head.jobKey} (order ${head.order}) — version ${versionId}: ${changes.map((change) => change.text).join(' | ')}`
    : (noNewVersionText ?? NO_NEW_VERSION_TEXT);
  return freezeOutcome({
    ok: true,
    hasExplanations: true,
    status,
    pipelineStatus: head.pipelineStatus ?? null,
    versionId,
    changes: Object.freeze(changes),
    missingContexts,
    noChangeReason: head.noChangeReason ?? null,
    reason: head.reason ?? null,
    detail: head.detail ?? null,
    failed: false,
    stale: false,
    headJobKey: head.jobKey,
    headOrder: head.order,
    generationKey: head.generationKey ?? frameGenerationKey,
    noNewVersionText,
    summaryText,
    timeline: Object.freeze(timeline),
    total: list.length,
    validCount: projected.length,
    rejectedCount,
    staleCount,
  });
}

/* -------------------------------------------------------------------------- */
/* Notification projection                                                    */
/* -------------------------------------------------------------------------- */

function notificationIsStale(event, options = {}) {
  if (event.state === NOTIFICATION_STATES.STALE) return true;
  const context = options.currentContext;
  if (!isPlainObject(context)) return false;
  if (typeof context.profileId === 'string' && event.profileId !== context.profileId) return true;
  if (isNonNegativeSafeInteger(context.learningEpoch) && event.learningEpoch !== context.learningEpoch) return true;
  if (typeof context.sessionId === 'string' && event.sessionId !== context.sessionId) return true;
  if (isNonNegativeSafeInteger(context.worldEpoch) && event.worldEpoch !== context.worldEpoch) return true;
  if (typeof context.jobKey === 'string' && event.jobKey !== context.jobKey) return true;
  return false;
}

/**
 * Validate and project transient notification events into display rows. RESULT
 * is always labeled exactly `candidate validat, nu publicat` with
 * `published: false`; PUBLISHED requires the validated real publication payload
 * (never candidate-only). Missing items keep a real `0 episodes`; foreign or
 * late events are reclassified STALE with a derived event id. Invalid events
 * are counted and skipped, never invented.
 */
export function projectNotificationRows(events, options = {}) {
  const list = Array.isArray(events) ? events : [];
  const rows = [];
  let rejected = 0;
  let staleCount = 0;
  let publishedCount = 0;
  for (const raw of list) {
    const validation = validateNotificationEvent(raw);
    if (!validation.ok) {
      rejected += 1;
      continue;
    }
    const event = validation.event;
    if (!NOTIFICATION_STATE_SET.has(event.state)) {
      rejected += 1;
      continue;
    }
    let state = event.state;
    let symbol = NOTIFICATION_SYMBOLS[state] ?? event.symbol;
    let text = state === NOTIFICATION_STATES.RESULT
      ? NOTIFICATION_LABELS.RESULT
      : (typeof event.text === 'string' && event.text.length > 0 ? event.text : NOTIFICATION_LABELS[state]);
    let published = false;
    let versionId = null;
    let candidateVersionId = event.candidateVersionId ?? null;
    let publication = null;
    let code = event.code ?? null;
    let detail = event.detail ?? null;
    let eventId = event.eventId;
    let stale = false;
    let originalState = event.state;
    if (notificationIsStale(event, options)) {
      stale = true;
      const derivedStale = event.state !== NOTIFICATION_STATES.STALE;
      const nextId = derivedStale ? `stale:${event.eventId}` : event.eventId;
      state = NOTIFICATION_STATES.STALE;
      symbol = NOTIFICATION_SYMBOLS.STALE;
      text = NOTIFICATION_LABELS.STALE;
      eventId = nextId;
      versionId = null;
      code = event.code ?? event.reason ?? 'STALE_JOB';
      detail = event.detail ?? (derivedStale ? `Stale ${event.state} event ignored` : null);
      staleCount += 1;
    } else if (state === NOTIFICATION_STATES.PUBLISHED) {
      const realPublication = isPlainObject(event.publication)
        && event.publication.published === true
        && typeof event.publication.versionId === 'string'
        && event.publication.versionId === event.versionId
        && event.published === true
        && typeof event.versionId === 'string'
        && event.versionId.length > 0;
      if (!realPublication) {
        rejected += 1;
        continue;
      }
      published = true;
      versionId = event.versionId;
      publication = event.publication;
      publishedCount += 1;
    } else {
      versionId = null;
      published = false;
    }
    const missingItems = (event.missingItems ?? []).map((item) => Object.freeze({
      key: item.key,
      label: item.label,
      state: item.state,
      episodeCount: item.episodeCount,
      text: `${item.label} (${item.key}): ${item.state}, ${item.episodeCount} episode${item.episodeCount === 1 ? '' : 's'}`,
    }));
    let displayText = state === NOTIFICATION_STATES.PUBLISHED && versionId
      ? `${text} — ${versionId}`
      : text;
    if (state === NOTIFICATION_STATES.PUBLISHED && publication && publication.appliedAtTick !== undefined) {
      displayText += ` (applied at tick ${publication.appliedAtTick})`;
    }
    if (missingItems.length > 0) {
      displayText += ` — ${missingItems.map((item) => item.text).join('; ')}`;
    }
    if (state === NOTIFICATION_STATES.STALE || state === NOTIFICATION_STATES.ERROR
      || state === NOTIFICATION_STATES.REJECTED || state === NOTIFICATION_STATES.INVALIDATED
      || state === NOTIFICATION_STATES.CANCELLED) {
      if (code) displayText += ` — ${code}`;
      if (detail) displayText += `: ${detail}`;
    } else if (missingItems.length === 0 && detail && state !== NOTIFICATION_STATES.RESULT) {
      displayText += ` — ${detail}`;
    }
    const row = Object.freeze({
      eventId,
      id: eventId,
      originalEventId: event.eventId,
      state,
      kind: state,
      originalState,
      symbol,
      text,
      displayText,
      published,
      versionId,
      candidateVersionId,
      code,
      reason: code,
      detail,
      missingItems: Object.freeze(missingItems),
      sessionId: event.sessionId,
      worldEpoch: event.worldEpoch,
      segmentId: event.segmentId,
      jobKey: event.jobKey,
      generationKey: event.generationKey,
      profileId: event.profileId,
      learningEpoch: event.learningEpoch,
      tick: event.tick,
      mode: event.mode,
      key: event.key,
      order: event.order,
      stale,
      publication,
      dataAttributes: Object.freeze({
        'data-event-id': eventId,
        'data-state': state,
        'data-kind': state,
        'data-published': published ? 'true' : 'false',
        'data-stale': stale ? 'true' : 'false',
        'data-segment-id': event.segmentId,
        'data-job-key': event.jobKey,
        'data-profile-id': event.profileId,
        'data-learning-epoch': String(event.learningEpoch),
        'data-tick': String(event.tick),
      }),
    });
    rows.push(row);
  }
  return Object.freeze({
    ok: true,
    rows: Object.freeze(rows),
    rejected,
    stale: staleCount,
    publishedCount,
  });
}

/* -------------------------------------------------------------------------- */
/* Profile read model (store + barrier + activation)                          */
/* -------------------------------------------------------------------------- */

function changeEvidenceSource(evidence) {
  if (evidence === null || evidence === undefined) return 'NO_EVIDENCE_RECORD';
  if (isPlainObject(evidence)) {
    if (typeof evidence.resolution === 'string' && evidence.resolution) return evidence.resolution;
    if (typeof evidence.evidenceState === 'string' && evidence.evidenceState) return evidence.evidenceState;
    if (typeof evidence.state === 'string' && evidence.state) return evidence.state;
    if (typeof evidence.source === 'string' && evidence.source) return evidence.source;
  }
  return 'EVIDENCE_RECORD';
}

function projectVersionChange(change) {
  const unit = typeof change.unit === 'string' ? change.unit : '';
  const oldValue = change.oldValue;
  const newValue = change.newValue;
  const oldFinite = isFiniteNumber(oldValue);
  const newFinite = isFiniteNumber(newValue);
  return Object.freeze({
    key: change.key,
    unit,
    oldValue: oldFinite ? oldValue : null,
    newValue: newFinite ? newValue : null,
    oldText: formatUnitValue(oldFinite ? oldValue : null, unit),
    newText: formatUnitValue(newFinite ? newValue : null, unit),
    deltaText: oldFinite && newFinite ? formatDelta(newValue - oldValue, unit) : 'null',
    origin: change.origin ?? null,
    reason: change.reason ?? null,
    segmentId: change.segmentId ?? null,
    interventionId: change.interventionId ?? null,
    evidence: change.evidence ?? null,
    evidenceSource: changeEvidenceSource(change.evidence),
    text: `${change.key}: ${formatUnitValue(oldFinite ? oldValue : null, unit)} → `
      + `${formatUnitValue(newFinite ? newValue : null, unit)} (${change.origin ?? 'UNKNOWN'}`
      + `${change.reason ? ` / ${change.reason}` : ''}; evidence ${changeEvidenceSource(change.evidence)})`,
  });
}

function projectHistoryVersion(version, store, activeVersionId, pendingVersionId) {
  const checksumCheck = typeof store.verifyVersion === 'function'
    ? store.verifyVersion(version.versionId)
    : { ok: false, reason: 'VERIFY_UNAVAILABLE' };
  const changes = Array.isArray(version.delta?.changes)
    ? version.delta.changes.map(projectVersionChange)
    : [];
  const provenance = isPlainObject(version.provenance) ? version.provenance : null;
  const sourceSegmentIds = copyArray(version.sourceSegmentIds);
  const sourceInterventionIds = copyArray(version.sourceInterventionIds);
  return Object.freeze({
    versionId: version.versionId,
    profileId: version.profileId,
    parentVersionId: version.parentVersionId ?? null,
    depth: isNonNegativeSafeInteger(version.depth) ? version.depth : 0,
    isBase: version.parentVersionId === null,
    isActive: activeVersionId !== null && version.versionId === activeVersionId,
    isPending: pendingVersionId !== null && version.versionId === pendingVersionId,
    checksum: version.checksum ?? null,
    checksumOk: checksumCheck.ok === true,
    checksumReason: checksumCheck.reason ?? null,
    schemaVersion: version.schemaVersion ?? null,
    catalogVersion: version.catalogVersion ?? null,
    engineVersion: version.engineVersion ?? null,
    units: version.units ?? null,
    provenance,
    origin: provenance?.origin ?? null,
    operation: provenance?.operation ?? null,
    reason: provenance?.reason ?? null,
    sourceCategory: version.sourceCategory ?? null,
    sourceSegmentIds: Object.freeze(sourceSegmentIds),
    sourceInterventionIds: Object.freeze(sourceInterventionIds),
    createdAt: version.createdAt ?? null,
    createdTick: isNonNegativeSafeInteger(version.createdTick) ? version.createdTick : null,
    changes: Object.freeze(changes),
    text: `${version.versionId}${version.parentVersionId ? ` ← ${version.parentVersionId}` : ' (base)'}`
      + ` · ${provenance?.origin ?? 'UNKNOWN'}/${provenance?.operation ?? 'UNKNOWN'}`
      + `${provenance?.reason ? ` (${provenance.reason})` : ''}`
      + ` · checksum ${checksumCheck.ok ? 'verified' : (checksumCheck.reason ?? 'unverified')}`
      + `${sourceSegmentIds.length ? ` · segments ${sourceSegmentIds.join(', ')}` : ''}`
      + `${sourceInterventionIds.length ? ` · interventions ${sourceInterventionIds.join(', ')}` : ''}`,
  });
}

function projectKeyRow(entry, activeVersion) {
  const definition = entry;
  const support = typeof getParameterSupport === 'function'
    ? getParameterSupport(entry.key)
    : null;
  const supportStatus = support?.status ?? entry.status ?? (entry.reserved ? 'RESERVED' : 'UNKNOWN');
  if (entry.reserved || entry.stage !== 'M') {
    return Object.freeze({
      key: entry.key,
      category: entry.category ?? null,
      stage: 'R',
      reserved: true,
      unit: null,
      min: null,
      max: null,
      value: null,
      valueText: 'null',
      origin: null,
      supportStatus: 'RESERVED',
      evidenceStatus: 'RESERVED',
      evidenceSource: 'RESERVED',
      reason: null,
      observed: false,
      text: `${entry.key}: null · RESERVED · RESERVED · RESERVED`,
    });
  }
  if (!activeVersion) {
    return Object.freeze({
      key: entry.key,
      category: entry.category ?? null,
      stage: 'M',
      reserved: false,
      unit: entry.unit ?? null,
      min: isFiniteNumber(entry.min) ? entry.min : null,
      max: isFiniteNumber(entry.max) ? entry.max : null,
      value: null,
      valueText: 'null',
      origin: null,
      supportStatus,
      evidenceStatus: 'MISSING_VERSION',
      evidenceSource: 'MISSING_VERSION',
      reason: null,
      observed: false,
      text: `${entry.key}: null · MISSING_VERSION · ${supportStatus} · MISSING_VERSION`,
    });
  }
  const parameters = isPlainObject(activeVersion.parameters) ? activeVersion.parameters : {};
  const hasParameter = Object.prototype.hasOwnProperty.call(parameters, entry.key)
    && isFiniteNumber(parameters[entry.key]);
  const value = hasParameter ? parameters[entry.key] : null;
  const evidenceMap = isPlainObject(activeVersion.evidenceByParameter) ? activeVersion.evidenceByParameter : null;
  const evidenceEntry = evidenceMap && isPlainObject(evidenceMap[entry.key]) ? evidenceMap[entry.key] : null;
  const origin = evidenceEntry?.origin ?? activeVersion.provenance?.origin ?? (hasParameter ? 'BASE' : null);
  let evidenceStatus;
  let evidenceSource;
  if (evidenceEntry === null) {
    evidenceStatus = 'NO_EVIDENCE_RECORD';
    evidenceSource = 'NO_EVIDENCE_RECORD';
  } else if (evidenceEntry.evidence === null || evidenceEntry.evidence === undefined) {
    evidenceStatus = 'UNOBSERVED';
    evidenceSource = origin === 'BASE' ? 'NO_EVIDENCE_RECORD' : 'UNOBSERVED';
  } else {
    evidenceStatus = 'OBSERVED';
    evidenceSource = changeEvidenceSource(evidenceEntry.evidence);
  }
  const reason = typeof evidenceEntry?.reason === 'string' ? evidenceEntry.reason : null;
  const valueText = formatUnitValue(value, entry.unit ?? null);
  return Object.freeze({
    key: entry.key,
    category: entry.category ?? null,
    stage: 'M',
    reserved: false,
    unit: entry.unit ?? null,
    min: isFiniteNumber(entry.min) ? entry.min : null,
    max: isFiniteNumber(entry.max) ? entry.max : null,
    value,
    valueText,
    origin,
    supportStatus,
    evidenceStatus,
    evidenceSource,
    reason,
    observed: evidenceStatus === 'OBSERVED',
    text: `${entry.key}: ${valueText} · ${origin ?? 'UNKNOWN'} · ${supportStatus} · ${evidenceStatus}`
      + `${reason ? ` · ${reason}` : ''}`,
  });
}

/**
 * Read-only profile projection from the real immutable store, learning-epoch
 * barrier and activation controller. Never mutates or fabricates a version:
 * a missing active version reports `MISSING_VERSION`, reserved keys display
 * `RESERVED`/`null`, unobserved keys display `UNOBSERVED`, and absent evidence
 * entries report `NO_EVIDENCE_RECORD`.
 */
export function buildProfileReadModel(input = {}) {
  const { store, barrier, activation } = input;
  if (!store || typeof store.getVersion !== 'function') {
    throw new TypeError('buildProfileReadModel requires a profile store');
  }
  if (!barrier || typeof barrier.getState !== 'function') {
    throw new TypeError('buildProfileReadModel requires a profile barrier');
  }
  const tick = isNonNegativeSafeInteger(input.tick) ? input.tick : 0;
  const state = barrier.getState();
  const pendingCommand = activation && typeof activation.getPendingCommand === 'function'
    ? activation.getPendingCommand()
    : null;
  const lastAppliedTarget = activation && typeof activation.getLastAppliedTarget === 'function'
    ? activation.getLastAppliedTarget()
    : null;
  const pendingBarrierRaw = typeof barrier.getPendingBarrier === 'function'
    ? barrier.getPendingBarrier()
    : null;
  const activeVersionId = typeof state.activeVersionId === 'string' ? state.activeVersionId : null;
  const activeVersion = activeVersionId !== null ? store.getVersion(activeVersionId) : null;
  const verify = activeVersionId !== null && typeof store.verifyVersion === 'function'
    ? store.verifyVersion(activeVersionId)
    : { ok: false, valid: false, reason: activeVersion ? 'VERIFY_UNAVAILABLE' : 'VERSION_NOT_FOUND' };
  const missingVersion = activeVersion === null ? 'MISSING_VERSION' : null;
  let activeSummary = null;
  if (activeVersion !== null) {
    activeSummary = Object.freeze({
      versionId: activeVersion.versionId,
      profileId: activeVersion.profileId,
      parentVersionId: activeVersion.parentVersionId ?? null,
      depth: isNonNegativeSafeInteger(activeVersion.depth) ? activeVersion.depth : 0,
      schemaVersion: activeVersion.schemaVersion ?? null,
      catalogVersion: activeVersion.catalogVersion ?? null,
      engineVersion: activeVersion.engineVersion ?? null,
      units: activeVersion.units ?? null,
      checksum: activeVersion.checksum ?? null,
      checksumOk: verify.ok === true,
      checksumReason: verify.reason ?? null,
      origin: activeVersion.provenance?.origin ?? null,
      operation: activeVersion.provenance?.operation ?? null,
      reason: activeVersion.provenance?.reason ?? null,
      provenance: activeVersion.provenance ?? null,
      sourceCategory: activeVersion.sourceCategory ?? null,
      sourceSegmentIds: Object.freeze(copyArray(activeVersion.sourceSegmentIds)),
      sourceInterventionIds: Object.freeze(copyArray(activeVersion.sourceInterventionIds)),
      createdAt: activeVersion.createdAt ?? null,
      createdTick: isNonNegativeSafeInteger(activeVersion.createdTick) ? activeVersion.createdTick : null,
    });
  }
  let history = { ok: false, complete: false, code: 'BASE_NOT_FOUND', chain: [], rows: [], gaps: [] };
  let profileIds = [];
  if (typeof state.profileId === 'string' && state.profileId.length > 0
    && typeof store.getHistoryReport === 'function') {
    const report = store.getHistoryReport(state.profileId);
    const pendingVersionId = pendingCommand?.profileId === state.profileId ? pendingCommand.versionId : null;
    const rows = Array.isArray(report.chain)
      ? report.chain.map((version) => projectHistoryVersion(
        version,
        store,
        activeVersionId,
        pendingVersionId,
      ))
      : [];
    history = Object.freeze({
      ok: report.ok === true,
      complete: report.complete === true,
      code: report.code ?? null,
      headVersionId: report.headVersionId ?? null,
      baseVersionId: report.baseVersionId ?? null,
      gaps: Object.freeze(copyArray(report.gaps)),
      chain: Object.freeze(copyArray(report.chain)),
      rows: Object.freeze(rows),
    });
  }
  if (typeof store.listVersions === 'function') {
    const versions = store.listVersions();
    const seen = new Set();
    for (const version of versions) {
      if (version && typeof version.profileId === 'string' && !seen.has(version.profileId)) {
        seen.add(version.profileId);
        profileIds.push(version.profileId);
      }
    }
    profileIds = profileIds.sort(compareCodeUnits);
  }
  const keyRows = PARAMETER_ENTRIES.map((entry) => projectKeyRow(entry, activeVersion));
  const pendingTarget = pendingCommand
    ? Object.freeze({
      commandId: pendingCommand.commandId ?? null,
      profileId: pendingCommand.profileId ?? null,
      versionId: pendingCommand.versionId ?? null,
      status: pendingCommand.status ?? null,
      origin: pendingCommand.origin ?? null,
      publishedAtTick: isNonNegativeSafeInteger(pendingCommand.publishedAtTick) ? pendingCommand.publishedAtTick : null,
      activateAtTick: isNonNegativeSafeInteger(pendingCommand.activateAtTick) ? pendingCommand.activateAtTick : null,
    })
    : null;
  const target = pendingTarget
    ? Object.freeze({
      profileId: pendingTarget.profileId,
      versionId: pendingTarget.versionId,
      status: 'PENDING',
      source: 'activation',
    })
    : activeSummary
      ? Object.freeze({
        profileId: activeSummary.profileId,
        versionId: activeSummary.versionId,
        status: 'ACTIVE',
        source: 'active',
      })
      : Object.freeze({
        profileId: state.profileId ?? null,
        versionId: activeVersionId,
        status: 'MISSING_VERSION',
        source: 'none',
      });
  const pendingBarrier = pendingBarrierRaw
    ? Object.freeze({
      barrierId: pendingBarrierRaw.barrierId ?? null,
      status: pendingBarrierRaw.status ?? null,
      path: pendingBarrierRaw.path ?? null,
      profileId: pendingBarrierRaw.profileId ?? null,
      targetVersionId: pendingBarrierRaw.targetVersionId ?? null,
      previousProfileId: pendingBarrierRaw.previousProfileId ?? null,
      requestedAtTick: isNonNegativeSafeInteger(pendingBarrierRaw.requestedAtTick) ? pendingBarrierRaw.requestedAtTick : null,
      resolveAtTick: isNonNegativeSafeInteger(pendingBarrierRaw.resolveAtTick) ? pendingBarrierRaw.resolveAtTick : null,
      provenance: pendingBarrierRaw.provenance ?? null,
      barrierReason: pendingBarrierRaw.barrierReason ?? null,
      activationOrigin: pendingBarrierRaw.activationOrigin ?? null,
      storeEffect: pendingBarrierRaw.storeEffect ?? null,
    })
    : null;
  const checksumSummary = activeSummary
    ? Object.freeze({
      ok: activeSummary.checksumOk,
      expected: activeVersion?.checksum ?? null,
      actual: activeVersion?.checksum ?? null,
      code: activeSummary.checksumReason,
    })
    : Object.freeze({
      ok: false,
      expected: null,
      actual: null,
      code: 'MISSING_VERSION',
    });
  return freezeOutcome({
    ok: true,
    tick,
    profileId: state.profileId ?? null,
    baseVersionId: state.baseVersionId ?? null,
    activeVersionId,
    learningEpoch: isNonNegativeSafeInteger(state.learningEpoch) ? state.learningEpoch : null,
    missingVersion,
    activeVersion: activeSummary,
    checksum: checksumSummary,
    pendingTarget,
    lastAppliedTarget: lastAppliedTarget ? Object.freeze({ ...lastAppliedTarget }) : null,
    target,
    pendingBarrier,
    history,
    keyRows: Object.freeze(keyRows),
    profileIds: Object.freeze(profileIds),
    warning: 'Restore, new profile and style reset rotate the learning epoch, close the open segment and invalidate unpublished old-generation jobs. XP, missions and progression are untouched.',
  });
}

/* -------------------------------------------------------------------------- */
/* Manual tuning read model                                                   */
/* -------------------------------------------------------------------------- */

function projectDraftDifferences(draft) {
  if (!draft || !isPlainObject(draft.values) || !isPlainObject(draft.baseParameters)) return [];
  const keys = Object.keys(draft.values).sort(compareV1Order);
  const differences = [];
  for (const key of keys) {
    const definition = getParameter(key);
    const unit = definition && definition.stage === 'M' ? definition.unit : '';
    const oldValue = Object.prototype.hasOwnProperty.call(draft.baseParameters, key)
      ? draft.baseParameters[key]
      : null;
    const newValue = draft.values[key];
    if (Object.is(oldValue, newValue)) continue;
    differences.push(Object.freeze({
      key,
      unit,
      oldValue: isFiniteNumber(oldValue) ? oldValue : null,
      newValue: isFiniteNumber(newValue) ? newValue : null,
      oldText: formatUnitValue(isFiniteNumber(oldValue) ? oldValue : null, unit),
      newText: formatUnitValue(isFiniteNumber(newValue) ? newValue : null, unit),
      deltaText: isFiniteNumber(oldValue) && isFiniteNumber(newValue)
        ? formatDelta(newValue - oldValue, unit)
        : 'null',
      evidence: null,
      evidenceSource: 'NO_EVIDENCE_RECORD',
      text: `${key}: ${formatUnitValue(isFiniteNumber(oldValue) ? oldValue : null, unit)} → `
        + `${formatUnitValue(isFiniteNumber(newValue) ? newValue : null, unit)}`
        + ` (${isFiniteNumber(oldValue) && isFiniteNumber(newValue) ? formatDelta(newValue - oldValue, unit) : 'null'}; MANUAL_TUNING, no evidence)`,
    }));
  }
  return differences;
}

function projectManualDraft(draft, state, currentBaseVersionId) {
  if (!draft || typeof draft !== 'object') return null;
  const differences = projectDraftDifferences(draft);
  const stale = typeof currentBaseVersionId === 'string' && draft.baseVersionId !== currentBaseVersionId;
  const profileMismatch = typeof state?.profileId === 'string' && draft.profileId !== state.profileId;
  const staleReason = profileMismatch ? 'PROFILE_MISMATCH' : (stale ? 'STALE_BASE' : null);
  return Object.freeze({
    draftId: draft.draftId,
    revision: isNonNegativeSafeInteger(draft.revision) ? draft.revision : 0,
    state: draft.state ?? null,
    profileId: draft.profileId ?? null,
    baseVersionId: draft.baseVersionId ?? null,
    baseChecksum: draft.baseChecksum ?? null,
    engineVersion: draft.engineVersion ?? null,
    units: draft.units ?? null,
    interventionId: draft.interventionId ?? null,
    reason: draft.reason ?? null,
    requestedVersionId: draft.requestedVersionId ?? null,
    createdAt: draft.createdAt ?? null,
    createdTick: isNonNegativeSafeInteger(draft.createdTick) ? draft.createdTick : null,
    values: Object.freeze(isPlainObject(draft.values) ? { ...draft.values } : {}),
    baseParameters: Object.freeze(isPlainObject(draft.baseParameters) ? { ...draft.baseParameters } : {}),
    differences: Object.freeze(differences),
    changeCount: differences.length,
    hasDifferences: differences.length > 0,
    stale,
    profileMismatch,
    staleReason,
    staleText: staleReason
      ? `Draft bound to ${draft.baseVersionId}${profileMismatch ? ` (profile ${draft.profileId})` : ''} — current base is ${currentBaseVersionId ?? 'MISSING'} (${staleReason})`
      : null,
  });
}

/**
 * Manual tuning projection: immutable draft bound to `baseVersionId`, slider
 * rows for the 24 V1 keys with canonical units/ranges, real staged differences
 * and pending apply summary. Zero differences are explicit; stale drafts keep
 * their bound base and report `STALE_BASE`/`PROFILE_MISMATCH` instead of
 * silently rebinding.
 */
export function buildManualReadModel(input = {}) {
  const { store, barrier, manualTuning, draft } = input;
  if (!store || typeof store.getVersion !== 'function') {
    throw new TypeError('buildManualReadModel requires a profile store');
  }
  if (!barrier || typeof barrier.getState !== 'function') {
    throw new TypeError('buildManualReadModel requires a profile barrier');
  }
  const tick = isNonNegativeSafeInteger(input.tick) ? input.tick : 0;
  const state = barrier.getState();
  const currentBaseVersionId = typeof state.baseVersionId === 'string' ? state.baseVersionId : null;
  const baseVersion = currentBaseVersionId !== null ? store.getVersion(currentBaseVersionId) : null;
  const draftProjection = projectManualDraft(draft, state, currentBaseVersionId);
  const pendingApplyRaw = manualTuning && typeof manualTuning.getPendingApply === 'function'
    ? manualTuning.getPendingApply()
    : null;
  const pendingApply = pendingApplyRaw
    ? Object.freeze({
      draftId: pendingApplyRaw.draftId ?? null,
      profileId: pendingApplyRaw.profileId ?? null,
      baseVersionId: pendingApplyRaw.baseVersionId ?? null,
      interventionId: pendingApplyRaw.interventionId ?? null,
      versionId: pendingApplyRaw.versionId ?? null,
      requestedAtTick: isNonNegativeSafeInteger(pendingApplyRaw.requestedAtTick) ? pendingApplyRaw.requestedAtTick : null,
      resolveAtTick: isNonNegativeSafeInteger(pendingApplyRaw.resolveAtTick) ? pendingApplyRaw.resolveAtTick : null,
      barrierId: pendingApplyRaw.barrierId ?? null,
    })
    : null;
  const sliders = V1_PARAMETER_KEYS.map((key) => {
    const definition = getParameter(key);
    const boundBaseValueRaw = draft && isPlainObject(draft.baseParameters)
      && Object.prototype.hasOwnProperty.call(draft.baseParameters, key)
      ? draft.baseParameters[key]
      : undefined;
    const baseValueRaw = boundBaseValueRaw !== undefined
      ? boundBaseValueRaw
      : (baseVersion && isPlainObject(baseVersion.parameters) && Object.prototype.hasOwnProperty.call(baseVersion.parameters, key)
        ? baseVersion.parameters[key]
        : definition.default);
    const stagedRaw = draft && isPlainObject(draft.values)
      && Object.prototype.hasOwnProperty.call(draft.values, key)
      ? draft.values[key]
      : baseValueRaw;
    const baseValue = isFiniteNumber(baseValueRaw) ? baseValueRaw : definition.default;
    const stagedValue = isFiniteNumber(stagedRaw) ? stagedRaw : baseValue;
    const currentBaseValue = baseVersion && isPlainObject(baseVersion.parameters)
      && isFiniteNumber(baseVersion.parameters[key])
      ? baseVersion.parameters[key]
      : definition.default;
    const changed = !Object.is(stagedValue, baseValue);
    return Object.freeze({
      key,
      label: definition.role,
      role: definition.role,
      category: definition.category,
      unit: definition.unit,
      min: definition.min,
      max: definition.max,
      step: sliderStepForDefinition(definition),
      baseValue,
      currentBaseValue,
      stagedValue,
      valueText: formatUnitValue(stagedValue, definition.unit),
      baseText: formatUnitValue(baseValue, definition.unit),
      changed,
      differsFromCurrentBase: !Object.is(stagedValue, currentBaseValue),
      sliderId: `learning-slider-${key}`,
      valueId: `learning-slider-value-${key}`,
      text: `${definition.role} (${key}) — ${formatUnitValue(stagedValue, definition.unit)}`
        + `${changed ? ` (base ${formatUnitValue(baseValue, definition.unit)})` : ''}`,
    });
  });
  const draftValues = draftProjection ? draftProjection.values : {};
  const baseView = Object.freeze({
    profileId: state.profileId ?? null,
    baseVersionId: currentBaseVersionId,
    present: baseVersion !== null,
    parameters: baseVersion && isPlainObject(baseVersion.parameters)
      ? Object.freeze({ ...baseVersion.parameters })
      : Object.freeze({}),
  });
  return freezeOutcome({
    ok: true,
    tick,
    profileId: state.profileId ?? null,
    baseView,
    currentBaseVersionId,
    currentBasePresent: baseVersion !== null,
    draft: draftProjection,
    draftStale: Boolean(draftProjection?.stale),
    pendingApply,
    sliders: Object.freeze(sliders),
    stagedValues: Object.freeze({ ...draftValues }),
    hint: 'Sliders stage an immutable draft bound to the current base version. Applying creates one MANUAL_TUNING version with no evidence and no XP, rotates the learning epoch, closes the open segment and invalidates unpublished old-generation jobs. Cancel, zero differences and stale bases are refused.',
    warning: 'Applying creates one immutable MANUAL_TUNING version with no evidence and no XP, rotates the learning epoch, closes the open segment and invalidates unpublished old-generation jobs.',
  });
}

/* -------------------------------------------------------------------------- */
/* Activation router (host pinning per profile)                               */
/* -------------------------------------------------------------------------- */

/**
 * Composition helper that owns one active activation controller at a time and
 * can re-pin it for a newly created profile during a barrier commit. The
 * previous controller is kept until the barrier result confirms publication, so
 * a refused switch restores the old binding without side effects. The router
 * itself is the activation port passed to the barrier and live learning loop.
 */
export function createProfileActivationRouter(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createProfileActivationRouter options must be a plain object');
  const { engineVersion, registry, initialProfileId, initialVersionId } = options;
  if (typeof engineVersion !== 'string' || engineVersion.length === 0) {
    throw new TypeError('engineVersion is required');
  }
  if (!registry || typeof registry !== 'object') throw new TypeError('registry port is required');
  if (typeof initialProfileId !== 'string' || initialProfileId.length === 0) {
    throw new TypeError('initialProfileId is required');
  }
  if (typeof initialVersionId !== 'string' || initialVersionId.length === 0) {
    throw new TypeError('initialVersionId is required');
  }
  const initialTick = isNonNegativeSafeInteger(options.initialTick) ? options.initialTick : 0;
  const makeController = typeof options.createController === 'function'
    ? options.createController
    : (request) => createActivationController({
      engineVersion: request.engineVersion,
      registry: request.registry,
      profileId: request.profileId,
      initialTick: request.initialTick,
    });
  let boundProfileId = initialProfileId;
  let current = createActivationController({
    engineVersion,
    registry,
    profileId: initialProfileId,
    initialTarget: {
      profileId: initialProfileId,
      versionId: initialVersionId,
    },
    initialTick,
  });
  let disposed = false;

  function safeDispose(controller) {
    if (!controller || typeof controller.dispose !== 'function') return;
    try {
      controller.dispose();
    } catch {
      // Best effort disposal of the replaced activation controller.
    }
  }

  function runForProfile(profileId, tick, run) {
    if (typeof profileId !== 'string' || profileId.length === 0) throw new TypeError('profileId is required');
    if (!isNonNegativeSafeInteger(tick)) throw new RangeError('tick must be a non-negative safe integer');
    if (typeof run !== 'function') throw new TypeError('run must be a function');
    if (disposed) throw new Error('activation router is disposed');
    if (profileId === boundProfileId) return run();
    if (current.getPendingCommand() !== null) return run();
    const previousController = current;
    const previousProfileId = boundProfileId;
    let next;
    try {
      next = makeController({
        engineVersion,
        registry,
        profileId,
        initialTick: tick,
      });
    } catch (error) {
      current = previousController;
      boundProfileId = previousProfileId;
      throw error;
    }
    if (!next || typeof next.publish !== 'function' || typeof next.applyAt !== 'function'
      || typeof next.getPendingCommand !== 'function') {
      current = previousController;
      boundProfileId = previousProfileId;
      throw new TypeError('activation controller factory returned an invalid controller');
    }
    current = next;
    boundProfileId = profileId;
    let result;
    try {
      result = run();
    } catch (error) {
      current = previousController;
      boundProfileId = previousProfileId;
      safeDispose(next);
      throw error;
    }
    const keepNext = Boolean(result && (
      (result.ok === true && (result.committed === true || result.initial === true))
      || result.failedAfterPublication === true
      || (result.activation && result.activation.status === 'PUBLISHED')
    ));
    if (!keepNext) {
      current = previousController;
      boundProfileId = previousProfileId;
      safeDispose(next);
    } else {
      safeDispose(previousController);
    }
    return result;
  }

  function dispose() {
    if (disposed) return { ok: true, disposed: true, alreadyDisposed: true };
    disposed = true;
    safeDispose(current);
    return { ok: true, disposed: true, alreadyDisposed: false };
  }

  return Object.freeze({
    get engineVersion() { return engineVersion; },
    get profileId() { return boundProfileId; },
    get controller() { return current; },
    publish: (request) => current.publish(request),
    applyAt: (tick) => current.applyAt(tick),
    getPendingCommand: () => current.getPendingCommand(),
    getLastAppliedTarget: () => current.getLastAppliedTarget(),
    activeProfile: () => current.activeProfile(),
    listCommands: () => current.listCommands(),
    getLastCommand: () => (typeof current.getLastCommand === 'function' ? current.getLastCommand() : null),
    stats: () => current.stats(),
    runForProfile,
    dispose,
    isDisposed: () => disposed,
  });
}

/* -------------------------------------------------------------------------- */
/* Barrier host (adopts applied learning activations into the current base)    */
/* -------------------------------------------------------------------------- */

/**
 * Host adapter over one active learning-epoch barrier. Forwards every barrier
 * method and adds `adoptActiveVersion({ profileId, versionId, tick })` so a
 * real applied learning activation can advance the barrier's current base and
 * active target without changing the learning epoch or creating a version
 * (LEARNING.md step 6). Rebuilding the barrier at adoption keeps the single
 * domain barrier implementation as the only state owner; the old instance is
 * disposed and no store/ledger/loop is duplicated.
 */
export function createProfileBarrierHost(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createProfileBarrierHost options must be a plain object');
  const { engineVersion, store, activation, segments, physical, jobs } = options;
  if (typeof engineVersion !== 'string' || engineVersion.length === 0) throw new TypeError('engineVersion is required');
  if (!store || typeof store.getVersion !== 'function') throw new TypeError('store port is required');
  if (!activation || typeof activation.publish !== 'function') throw new TypeError('activation port is required');
  if (!segments || typeof segments.current !== 'function') throw new TypeError('segments port is required');
  if (!physical || typeof physical.snapshot !== 'function') throw new TypeError('physical port is required');
  if (!jobs || typeof jobs.cancelGeneration !== 'function') throw new TypeError('jobs port is required');
  const makeBarrier = typeof options.createBarrier === 'function'
    ? options.createBarrier
    : (barrierOptions) => createProfileBarrier(barrierOptions);
  const fixed = {
    store,
    activation,
    segments,
    physical,
    jobs,
    engineVersion,
    ...(options.maxHistory !== undefined ? { maxHistory: options.maxHistory } : {}),
  };
  const initial = {
    profileId: options.profileId ?? null,
    baseVersionId: options.baseVersionId ?? null,
    activeVersionId: options.activeVersionId ?? options.baseVersionId ?? null,
    learningEpoch: isNonNegativeSafeInteger(options.learningEpoch) ? options.learningEpoch : 0,
  };
  let current = makeBarrier({
    ...fixed,
    profileId: initial.profileId,
    baseVersionId: initial.baseVersionId,
    activeVersionId: initial.activeVersionId,
    learningEpoch: initial.learningEpoch,
  });
  let disposed = false;
  let adoptions = 0;

  function adoptActiveVersion(input = {}) {
    if (disposed) return freezeOutcome({ ok: false, status: 'REJECTED', adopted: false, code: PROFILE_REASONS.DISPOSED });
    if (!isPlainObject(input)) {
      return freezeOutcome({ ok: false, status: 'REJECTED', adopted: false, code: PROFILE_REASONS.INVALID_REQUEST });
    }
    const profileId = input.profileId;
    const versionId = input.versionId;
    if (typeof profileId !== 'string' || profileId.length === 0) {
      return freezeOutcome({ ok: false, status: 'REJECTED', adopted: false, code: PROFILE_REASONS.INVALID_PROFILE_ID });
    }
    if (typeof versionId !== 'string' || versionId.length === 0) {
      return freezeOutcome({ ok: false, status: 'REJECTED', adopted: false, code: PROFILE_REASONS.INVALID_VERSION_ID });
    }
    const state = current.getState();
    if (state.profileId !== profileId) {
      return freezeOutcome({ ok: false, status: 'REJECTED', adopted: false, code: PROFILE_REASONS.PROFILE_MISMATCH });
    }
    if (state.baseVersionId === versionId && state.activeVersionId === versionId) {
      return freezeOutcome({
        ok: true,
        status: PROFILE_REASONS.ALREADY_ACTIVE,
        adopted: false,
        profileId,
        versionId,
        learningEpoch: state.learningEpoch,
        state: freezeOutcome({ ...state }),
      });
    }
    if (typeof current.getPendingBarrier === 'function' && current.getPendingBarrier() !== null) {
      return freezeOutcome({ ok: false, status: 'REJECTED', adopted: false, code: PROFILE_REASONS.CHANGE_PENDING });
    }
    const version = store.getVersion(versionId);
    if (!version || version.profileId !== profileId) {
      return freezeOutcome({ ok: false, status: 'REJECTED', adopted: false, code: PROFILE_REASONS.VERSION_NOT_FOUND });
    }
    if (version.engineVersion !== engineVersion) {
      return freezeOutcome({ ok: false, status: 'REJECTED', adopted: false, code: PROFILE_REASONS.ENGINE_MISMATCH });
    }
    const nextOptions = {
      ...fixed,
      profileId,
      baseVersionId: versionId,
      activeVersionId: versionId,
      learningEpoch: state.learningEpoch,
    };
    let next;
    try {
      next = makeBarrier(nextOptions);
    } catch (error) {
      return freezeOutcome({
        ok: false,
        status: 'REJECTED',
        adopted: false,
        code: PROFILE_REASONS.INVALID_OPTIONS,
        detail: errorDetails(error).message,
      });
    }
    const previous = current;
    current = next;
    adoptions += 1;
    if (previous && typeof previous.dispose === 'function') {
      try { previous.dispose(); } catch { /* old barrier disposal is best effort */ }
    }
    return freezeOutcome({
      ok: true,
      status: 'ADOPTED',
      adopted: true,
      profileId,
      versionId,
      previousBaseVersionId: state.baseVersionId,
      learningEpoch: state.learningEpoch,
      tick: isNonNegativeSafeInteger(input.tick) ? input.tick : null,
      state: freezeOutcome({ ...current.getState() }),
    });
  }

  function dispose() {
    if (disposed) return freezeOutcome({ ok: true, disposed: true, alreadyDisposed: true });
    disposed = true;
    const result = typeof current.dispose === 'function' ? current.dispose() : { ok: true, disposed: true };
    return freezeOutcome({ ...result, alreadyDisposed: false });
  }

  return Object.freeze({
    get engineVersion() { return engineVersion; },
    get maxHistory() { return current.maxHistory; },
    get barrier() { return current; },
    restore: (request) => current.restore(request),
    importProfile: (request) => current.importProfile(request),
    createNewProfile: (request) => current.createNewProfile(request),
    resetStyle: (request) => current.resetStyle(request),
    requestChange: (request) => current.requestChange(request),
    getState: () => current.getState(),
    getPendingBarrier: () => current.getPendingBarrier(),
    getLastBarrier: () => current.getLastBarrier(),
    listBarriers: () => current.listBarriers(),
    getCurrentGeneration: () => current.getCurrentGeneration(),
    listGenerations: () => current.listGenerations(),
    checkGeneration: (identity) => current.checkGeneration(identity),
    stats: () => freezeOutcome({ ...current.stats(), adoptions, host: 'learning-ui-barrier-host' }),
    clear: () => current.clear(),
    adoptActiveVersion,
    adoptions: () => adoptions,
    isDisposed: () => disposed,
    dispose,
  });
}

/* -------------------------------------------------------------------------- */
/* UI service (read models + confirmed intent paths)                          */
/* -------------------------------------------------------------------------- */

function barrierKindFromPath(path) {
  if (path === PROFILE_BARRIER_PATHS.RESET_STYLE) return 'resetStyle';
  if (path === PROFILE_BARRIER_PATHS.NEW_PROFILE) return 'newProfile';
  return 'restore';
}

function pendingBarrierSummary(pending) {
  if (!pending) return null;
  return Object.freeze({
    method: pending.method,
    path: pending.path ?? null,
    targetProfileId: pending.targetProfileId ?? null,
    resolveAtTick: pending.resolveAtTick ?? null,
    request: Object.freeze({ ...pending.request }),
  });
}

function manualDataView(draft) {
  if (!draft || typeof draft !== 'object') return null;
  return Object.freeze({
    draftId: draft.draftId ?? null,
    revision: draft.revision ?? null,
    profileId: draft.profileId ?? null,
    baseVersionId: draft.baseVersionId ?? null,
    state: draft.state ?? null,
  });
}

function outcomeSummary(result) {
  if (!result) return null;
  return Object.freeze({
    ok: result.ok === true,
    status: result.status ?? null,
    code: result.code ?? result.status ?? null,
    reason: result.reason ?? null,
    versionId: result.versionId ?? null,
    versionCreated: result.versionCreated === true,
    epochInvalidated: result.epochInvalidated === true,
    xpGranted: result.xpGranted ?? 0,
    xpDelta: result.xpDelta ?? 0,
    missionsCompleted: result.missionsCompleted ?? 0,
    learningJobsCreated: result.learningJobsCreated ?? 0,
    evidenceWrites: result.evidenceWrites ?? 0,
    observationEntries: result.observationEntries ?? 0,
    progressionCalls: result.progressionCalls ?? 0,
  });
}

/**
 * UI service over the real domain foundations. Holds only UI-local draft and
 * pending-resolution references; never owns a ledger, store, loop or renderer.
 * `tick(tick)` resolves pending two-call barrier/manual transactions at tick
 * boundaries, keeps the live learning-loop context synchronized and applies
 * pending activations via `loop.advanceTick` (which emits PUBLISHED only from a
 * real APPLIED activation result).
 */
export function createLearningUiService(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createLearningUiService options must be a plain object');
  const { store, barrier, manualTuning, loop } = options;
  if (!store || typeof store.getVersion !== 'function') throw new TypeError('store port is required');
  if (!barrier || typeof barrier.restore !== 'function' || typeof barrier.getState !== 'function') {
    throw new TypeError('barrier port is required');
  }
  if (!manualTuning || typeof manualTuning.bindDraft !== 'function' || typeof manualTuning.applyDraft !== 'function') {
    throw new TypeError('manualTuning controller is required');
  }
  const activation = options.activation ?? null;
  const activationBinding = options.activationBinding ?? null;
  const getTick = typeof options.getTick === 'function' ? options.getTick : () => 0;
  const suggestNewProfileIdOption = typeof options.suggestNewProfileId === 'function'
    ? options.suggestNewProfileId
    : null;
  let activeDraft = null;
  let pendingBarrier = null;
  let lastProfileResult = null;
  let lastManualResult = null;
  let lastOperation = null;
  const counters = {
    reads: 0,
    profileOps: 0,
    manualOps: 0,
    ticks: 0,
  };

  function resolveTick(explicit) {
    if (isNonNegativeSafeInteger(explicit)) return explicit;
    const value = getTick();
    return isNonNegativeSafeInteger(value) ? value : 0;
  }

  function currentState() {
    return barrier.getState();
  }

  function outcomeMessage(kind, result) {
    if (!result || result.ok !== true) {
      const code = result?.code ?? result?.reason ?? 'REJECTED';
      const detail = typeof result?.detail === 'string' && result.detail ? ` — ${result.detail}` : '';
      const nested = Array.isArray(result?.nestedReasons) && result.nestedReasons.length
        ? ` [${result.nestedReasons.join(', ')}]`
        : '';
      return `${code}${detail}${nested}`;
    }
    const status = result.status ?? result.code ?? 'ACCEPTED';
    if (kind === 'restore' || kind === 'resetStyle' || kind === 'newProfile') {
      if (status === 'PENDING') {
        const label = kind === 'resetStyle' ? 'Reset style' : kind === 'newProfile' ? 'New profile' : 'Restore';
        return `${label} pending — ${result.profileId ?? ''}/${result.versionId ?? result.targetVersionId ?? ''}`
          + ` commits at tick ${result.resolveAtTick ?? '?'}; learning epoch rotates on commit.`;
      }
      if (status === 'COMMITTED') {
        return `Profile change committed at tick ${result.committedAtTick ?? '?'} — `
          + `${result.profileId}/${result.versionId}; learning epoch ${result.learningEpoch}.`
          + ' XP, missions and progression are untouched.';
      }
      if (status === 'INITIAL_ACTIVATION') {
        return `New profile activated — ${result.profileId}/${result.versionId}.`
          + ' XP, missions and progression are untouched.';
      }
      if (status === 'ALREADY_ACTIVE') {
        return `ALREADY_ACTIVE — ${result.profileId}/${result.versionId} is already active; no barrier opened.`;
      }
      if (status === 'SAME_TARGET') {
        return `SAME_TARGET — ${result.profileId}/${result.versionId} is already the current base; no barrier opened.`;
      }
      return status;
    }
    if (kind === 'manualApply') {
      if (status === 'PENDING') {
        return `MANUAL_TUNING version ${result.versionId} created — pending epoch commit at tick ${result.resolveAtTick ?? '?'}; no evidence and no XP.`;
      }
      if (status === 'PENDING_EARLY') return `MANUAL_TUNING apply still pending at tick ${result.checkedTick ?? '?'}.`;
      if (status === 'APPLIED') {
        return `MANUAL_TUNING version ${result.versionId} applied at tick ${result.resolvedAtTick ?? result.committedAtTick ?? '?'}; no evidence and no XP.`;
      }
      if (status === 'ALREADY_APPLIED') {
        return `ALREADY_APPLIED — draft already produced ${result.versionId}; no new version.`;
      }
      return status;
    }
    if (kind === 'manualCancel') {
      if (status === 'CANCELLED') return 'Draft cancelled — no version created; no evidence and no XP.';
      return status;
    }
    if (kind === 'manualStage') {
      if (status === 'DRAFT') {
        if (result.duplicate === true) return `No change — draft revision ${result.revision} unchanged.`;
        return `Staged ${result.draftId} revision ${result.revision} (${result.changeCount} difference${result.changeCount === 1 ? '' : 's'}).`;
      }
      return status;
    }
    return status;
  }

  function normalizeOutcome(kind, raw) {
    if (!raw || typeof raw !== 'object') {
      return freezeOutcome({
        ok: false,
        code: LEARNING_UI_CODES.INVALID_RESPONSE,
        reason: LEARNING_UI_CODES.INVALID_RESPONSE,
        status: 'REJECTED',
        message: 'Domain operation returned no result',
        xpGranted: 0,
        xpDelta: 0,
        missionsCompleted: 0,
        learningJobsCreated: 0,
        evidenceWrites: 0,
        observationEntries: 0,
        progressionCalls: 0,
      });
    }
    const ok = raw.ok === true;
    const status = raw.status ?? (ok ? 'ACCEPTED' : 'REJECTED');
    const code = typeof raw.code === 'string' && raw.code
      ? raw.code
      : (ok && typeof raw.status === 'string' && raw.status
        ? raw.status
        : (typeof raw.reason === 'string' && raw.reason ? raw.reason : (ok ? 'ACCEPTED' : 'REJECTED')));
    const reason = typeof raw.reason === 'string' && raw.reason ? raw.reason : code;
    const message = outcomeMessage(kind, { ...raw, status });
    return freezeOutcome({
      ...raw,
      ok,
      status,
      code,
      reason,
      message,
      xpGranted: raw.xpGranted ?? 0,
      xpDelta: raw.xpDelta ?? 0,
      missionsCompleted: raw.missionsCompleted ?? 0,
      learningJobsCreated: raw.learningJobsCreated ?? 0,
      evidenceWrites: raw.evidenceWrites ?? 0,
      observationEntries: raw.observationEntries ?? 0,
      progressionCalls: raw.progressionCalls ?? 0,
    });
  }

  function errorOutcome(kind, error) {
    const details = errorDetails(error);
    const code = details.code ?? details.reason ?? 'INVALID_REQUEST';
    return normalizeOutcome(kind, {
      ok: false,
      status: 'REJECTED',
      code,
      reason: details.reason ?? code,
      detail: details.message,
    });
  }

  function suggestNewProfileId() {
    if (suggestNewProfileIdOption) {
      try {
        const suggested = suggestNewProfileIdOption();
        if (typeof suggested === 'string' && suggested.trim()) return suggested;
      } catch {
        // Fall through to the deterministic default suggestion.
      }
    }
    const state = currentState();
    const existing = new Set();
    if (typeof store.listVersions === 'function') {
      for (const version of store.listVersions()) {
        if (version && typeof version.profileId === 'string') existing.add(version.profileId);
      }
    }
    const base = typeof state.profileId === 'string' && state.profileId
      ? state.profileId
      : 'profile-academy-local';
    const safeBase = base.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'profile';
    for (let index = 1; index < 10000; index += 1) {
      const candidate = `${safeBase}-new-${index}`;
      if (!existing.has(candidate)) return candidate;
    }
    return `${safeBase}-new-9999`;
  }

  function ensureDraftForCurrentBase() {
    if (activeDraft !== null) return { ok: true, draft: activeDraft, created: false };
    const state = currentState();
    let bound;
    try {
      bound = manualTuning.bindDraft({
        profileId: state.profileId,
        baseVersionId: state.baseVersionId,
      });
    } catch (error) {
      return { ok: false, outcome: errorOutcome('manualStage', error) };
    }
    if (!bound || bound.ok !== true) {
      const normalized = normalizeOutcome('manualStage', bound);
      lastManualResult = normalized;
      return { ok: false, outcome: normalized };
    }
    activeDraft = bound.draft;
    return { ok: true, draft: activeDraft, created: true };
  }

  function invokeBarrier(method, request, kind) {
    counters.profileOps += 1;
    let raw;
    try {
      raw = barrier[method](request);
    } catch (error) {
      const outcome = errorOutcome(kind, error);
      lastProfileResult = outcome;
      lastOperation = Object.freeze({ kind, ok: false, code: outcome.code, tick: request.tick });
      return outcome;
    }
    if (raw && raw.ok === true && raw.status === 'PENDING' && raw.pending === true) {
      pendingBarrier = {
        method,
        path: raw.path ?? null,
        request: { ...request },
        targetProfileId: raw.profileId ?? request.profileId ?? null,
        resolveAtTick: isNonNegativeSafeInteger(raw.resolveAtTick) ? raw.resolveAtTick : request.tick + 1,
      };
    }
    const outcome = normalizeOutcome(kind, raw);
    lastProfileResult = outcome;
    lastOperation = Object.freeze({
      kind,
      ok: raw?.ok === true,
      status: raw?.status ?? null,
      code: raw?.code ?? raw?.status ?? null,
      tick: request.tick,
    });
    return outcome;
  }

  function restore(payload, restoreOptions = {}) {
    const versionId = typeof payload === 'string'
      ? payload
      : (isPlainObject(payload) ? payload.versionId : undefined);
    const tick = resolveTick(restoreOptions.tick ?? (isPlainObject(payload) ? payload.tick : undefined));
    const request = { tick, versionId };
    if (isPlainObject(payload) && typeof payload.profileId === 'string') {
      request.profileId = payload.profileId;
    }
    return invokeBarrier('restore', request, 'restore');
  }

  function newProfile(payload = {}) {
    const requestPayload = typeof payload === 'string' ? { profileId: payload } : (isPlainObject(payload) ? payload : {});
    const tick = resolveTick(requestPayload.tick);
    const profileId = typeof requestPayload.profileId === 'string' && requestPayload.profileId.trim().length > 0
      ? requestPayload.profileId.trim()
      : suggestNewProfileId();
    if (profileId.includes(':')) {
      // Live learning notification identities are colon-delimited
      // (`gen:<profileId>:<epoch>:<base>`); refuse colon ids before any write.
      const refusal = normalizeOutcome('newProfile', {
        ok: false,
        status: 'REJECTED',
        code: PROFILE_REASONS.INVALID_PROFILE_ID,
        reason: PROFILE_REASONS.INVALID_PROFILE_ID,
        detail: 'Profile ids for live learning must not contain ":"',
      });
      lastProfileResult = refusal;
      lastOperation = Object.freeze({ kind: 'newProfile', ok: false, code: refusal.code, tick });
      return refusal;
    }
    const request = { tick, profileId, reason: 'NEW_PROFILE' };
    return invokeBarrier('createNewProfile', request, 'newProfile');
  }

  function resetStyle(payload = {}) {
    const requestPayload = isPlainObject(payload) ? payload : {};
    const tick = resolveTick(requestPayload.tick);
    const request = { tick };
    if (typeof requestPayload.profileId === 'string') request.profileId = requestPayload.profileId;
    return invokeBarrier('resetStyle', request, 'resetStyle');
  }

  function stageManualValue(payload = {}) {
    const requestPayload = isPlainObject(payload) ? payload : {};
    const key = requestPayload.key;
    const value = requestPayload.value;
    counters.manualOps += 1;
    let validation;
    try {
      validation = validateManualTuningValue(key, value);
    } catch (error) {
      return errorOutcome('manualStage', error);
    }
    if (!validation || validation.ok !== true) {
      const outcome = normalizeOutcome('manualStage', validation);
      lastManualResult = outcome;
      return outcome;
    }
    const ensured = ensureDraftForCurrentBase();
    if (!ensured.ok) return ensured.outcome;
    const hadDraft = activeDraft !== null;
    let updated;
    try {
      updated = manualTuning.updateValue(ensured.draft, key, value);
    } catch (error) {
      return errorOutcome('manualStage', error);
    }
    if (updated && updated.ok === true && updated.draft) {
      activeDraft = updated.draft;
    } else if (!hadDraft && ensured.created) {
      // A failed stage on a temporary draft leaves no active draft behind.
      activeDraft = null;
    }
    const outcome = normalizeOutcome('manualStage', updated);
    lastManualResult = outcome;
    return outcome;
  }

  function resetManualKey(payload = {}) {
    const requestPayload = isPlainObject(payload) ? payload : {};
    const key = requestPayload.key;
    counters.manualOps += 1;
    const ensured = ensureDraftForCurrentBase();
    if (!ensured.ok) return ensured.outcome;
    let updated;
    try {
      updated = manualTuning.resetValue(ensured.draft, key);
    } catch (error) {
      return errorOutcome('manualStage', error);
    }
    if (updated && updated.ok === true && updated.draft) activeDraft = updated.draft;
    const outcome = normalizeOutcome('manualStage', updated);
    lastManualResult = outcome;
    return outcome;
  }

  function cancelManualTuning() {
    counters.manualOps += 1;
    const hadDraft = activeDraft !== null;
    const ensured = ensureDraftForCurrentBase();
    if (!ensured.ok) return ensured.outcome;
    let result;
    try {
      result = manualTuning.cancelDraft(ensured.draft);
    } catch (error) {
      return errorOutcome('manualCancel', error);
    }
    if (result && result.ok === true) {
      activeDraft = null;
    } else if (!hadDraft) {
      activeDraft = null;
    }
    const outcome = normalizeOutcome('manualCancel', result);
    lastManualResult = outcome;
    return outcome;
  }

  function applyManualTuning(payload = {}) {
    const requestPayload = isPlainObject(payload) ? payload : {};
    const tick = resolveTick(requestPayload.tick);
    counters.manualOps += 1;
    const hadDraft = activeDraft !== null;
    const ensured = ensureDraftForCurrentBase();
    if (!ensured.ok) return ensured.outcome;
    let result;
    try {
      result = manualTuning.applyDraft(ensured.draft, { tick });
    } catch (error) {
      return errorOutcome('manualApply', error);
    }
    if (result && result.ok === true) {
      activeDraft = null;
    } else if (!hadDraft && result?.code !== 'STALE_BASE' && result?.status !== 'PENDING') {
      // Keep a bound draft after NO_DIFFERENCES so cancel surfaces
      // CANCEL_WITHOUT_DIFFERENCES; other failures on a temporary draft do not
      // leave a phantom draft.
      if (result?.code === 'NO_DIFFERENCES' || result?.status === 'NO_DIFFERENCES') {
        activeDraft = ensured.draft;
      } else {
        activeDraft = null;
      }
    }
    const outcome = normalizeOutcome('manualApply', result);
    lastManualResult = outcome;
    lastOperation = Object.freeze({
      kind: 'manualApply',
      ok: result?.ok === true,
      status: result?.status ?? null,
      code: result?.code ?? result?.status ?? null,
      tick,
    });
    return outcome;
  }

  function syncLoopContext(tick) {
    if (!loop || typeof loop.getContext !== 'function' || typeof loop.handleProfileChange !== 'function') {
      return null;
    }
    let state;
    try {
      state = currentState();
    } catch {
      return null;
    }
    const context = loop.getContext();
    if (!context || typeof state.profileId !== 'string' || state.profileId.length === 0) return null;
    if (context.profileId === state.profileId
      && context.learningEpoch === state.learningEpoch
      && context.baseVersionId === state.baseVersionId) {
      return null;
    }
    try {
      const result = loop.handleProfileChange({
        playerId: context.playerId,
        profileId: state.profileId,
        learningEpoch: state.learningEpoch,
        baseVersionId: state.baseVersionId,
        sessionId: context.sessionId,
        worldEpoch: context.worldEpoch,
      }, { tick });
      if (activeDraft !== null && activeDraft.profileId !== state.profileId) {
        activeDraft = null;
      }
      return result;
    } catch {
      return null;
    }
  }

  function tick(tickInput) {
    counters.ticks += 1;
    const tickNow = resolveTick(tickInput);
    let manualResolution = null;
    let profileResolution = null;
    let manualOutcome = null;
    let profileOutcome = null;
    let resolvedKind = null;
    let pendingManual = null;
    try {
      pendingManual = typeof manualTuning.getPendingApply === 'function'
        ? manualTuning.getPendingApply()
        : null;
    } catch {
      pendingManual = null;
    }
    if (pendingManual !== null) {
      if (tickNow >= (pendingManual.resolveAtTick ?? 0)) {
        try {
          manualResolution = manualTuning.resolvePending({ tick: tickNow });
        } catch (error) {
          manualResolution = { ok: false, status: 'REJECTED', code: errorDetails(error).code ?? 'INVALID_REQUEST', reason: errorDetails(error).reason ?? 'INVALID_REQUEST', detail: errorDetails(error).message };
        }
        manualOutcome = normalizeOutcome('manualApply', manualResolution);
        lastManualResult = manualOutcome;
        resolvedKind = 'manualApply';
      }
    } else if (pendingBarrier !== null && tickNow >= pendingBarrier.resolveAtTick) {
      const pending = pendingBarrier;
      resolvedKind = pending.path ? barrierKindFromPath(pending.path) : pending.method;
      const run = () => barrier[pending.method]({ ...pending.request, tick: tickNow });
      let result;
      try {
        result = activationBinding && typeof activationBinding.runForProfile === 'function'
          ? activationBinding.runForProfile(pending.targetProfileId, tickNow, run)
          : run();
      } catch (error) {
        const details = errorDetails(error);
        result = { ok: false, status: 'REJECTED', code: details.code ?? details.reason ?? 'INVALID_REQUEST', reason: details.reason ?? details.code ?? 'INVALID_REQUEST', detail: details.message };
      }
      profileResolution = result;
      profileOutcome = normalizeOutcome(resolvedKind ?? 'restore', result);
      lastProfileResult = profileOutcome;
      const stillPending = result && result.ok === true && result.status === 'PENDING' && result.pending === true;
      if (!stillPending) pendingBarrier = null;
      lastOperation = Object.freeze({
        kind: resolvedKind,
        ok: result?.ok === true,
        status: result?.status ?? null,
        code: result?.code ?? result?.status ?? null,
        tick: tickNow,
      });
    }
    const loopSync = syncLoopContext(tickNow);
    let loopResult = null;
    let loopError = null;
    if (loop && typeof loop.advanceTick === 'function') {
      try {
        loopResult = loop.advanceTick({ tick: tickNow });
      } catch (error) {
        const details = errorDetails(error);
        loopError = Object.freeze({
          code: details.code ?? details.reason ?? 'LEARNING_LOOP_FAILED',
          message: details.message,
        });
      }
    }
    let adoption = null;
    if (loopResult && loopResult.applied === true && loopResult.publication
      && typeof barrier.adoptActiveVersion === 'function') {
      try {
        adoption = barrier.adoptActiveVersion({
          profileId: loopResult.publication.profileId,
          versionId: loopResult.publication.versionId,
          tick: tickNow,
        });
      } catch (error) {
        adoption = freezeOutcome({
          ok: false,
          status: 'REJECTED',
          adopted: false,
          code: errorDetails(error).code ?? 'INVALID_REQUEST',
          detail: errorDetails(error).message,
        });
      }
      if (adoption && adoption.adopted === true) syncLoopContext(tickNow);
    }
    return freezeOutcome({
      ok: loopError === null,
      tick: tickNow,
      profileResolution: profileOutcome,
      manualResolution: manualOutcome,
      loopSync,
      loop: loopResult,
      loopError,
      adoption,
      pendingBarrier: pendingBarrierSummary(pendingBarrier),
      pendingManual: pendingManual !== null && typeof manualTuning.getPendingApply === 'function'
        ? manualTuning.getPendingApply()
        : null,
    });
  }

  function read(payload = {}) {
    counters.reads += 1;
    const tickNow = resolveTick(isPlainObject(payload) ? payload.tick : undefined);
    const profile = buildProfileReadModel({ store, barrier, activation, tick: tickNow });
    const explanationFrame = aggregateExplanationFrame(
      loop && typeof loop.listExplanations === 'function' ? loop.listExplanations() : [],
      { currentContext: loop && typeof loop.getContext === 'function' ? loop.getContext() : null },
    );
    const manual = buildManualReadModel({
      store,
      barrier,
      manualTuning,
      draft: activeDraft,
      tick: tickNow,
    });
    const pendingBarrierInfo = pendingBarrierSummary(pendingBarrier);
    return freezeOutcome({
      schemaVersion: 1,
      tick: tickNow,
      profile,
      explanations: explanationFrame,
      manual,
      pending: Object.freeze({
        barrier: pendingBarrierInfo,
        manual: manual.pendingApply,
      }),
      lastProfileResult: outcomeSummary(lastProfileResult),
      lastManualResult: outcomeSummary(lastManualResult),
      lastOperation: lastOperation ? Object.freeze({ ...lastOperation }) : null,
      newProfileSuggestion: suggestNewProfileId(),
      ui: Object.freeze({
        keyListeners: 0,
        panelId: LEARNING_PANEL_ID,
        hotkey: LEARNING_PANEL_HOTKEY,
      }),
    });
  }

  function stats() {
    let pendingManual = null;
    try {
      pendingManual = typeof manualTuning.getPendingApply === 'function' ? manualTuning.getPendingApply() : null;
    } catch {
      pendingManual = null;
    }
    return freezeOutcome({
      tickHz: LEARNING_UI_TICK_HZ,
      refreshTicks: LEARNING_UI_REFRESH_TICKS,
      counters: Object.freeze({ ...counters }),
      pendingBarrier: pendingBarrierSummary(pendingBarrier),
      pendingManual,
      activeDraft: manualDataView(activeDraft),
      lastOperation: lastOperation ? Object.freeze({ ...lastOperation }) : null,
      xpGranted: 0,
      xpDelta: 0,
      evidenceWrites: 0,
      observationEntries: 0,
      progressionCalls: 0,
      keyListeners: 0,
      globalListeners: 0,
    });
  }

  return Object.freeze({
    version: '346-learning-ui-service-v1',
    read,
    tick,
    restore,
    newProfile,
    resetStyle,
    stageManualValue,
    resetManualKey,
    cancelManualTuning,
    applyManualTuning,
    suggestNewProfileId,
    getActiveDraft: () => activeDraft,
    getPendingBarrier: () => pendingBarrierSummary(pendingBarrier),
    getLastProfileResult: () => lastProfileResult,
    getLastManualResult: () => lastManualResult,
    getLastOperation: () => (lastOperation ? Object.freeze({ ...lastOperation }) : null),
    stats,
    dispose() {
      activeDraft = null;
      pendingBarrier = null;
      return freezeOutcome({ ok: true, disposed: true, keyListeners: 0, globalListeners: 0 });
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Accessible learning/profile panel (shared panel host)                      */
/* -------------------------------------------------------------------------- */

function countDescendants(node) {
  let total = 1;
  for (const child of node.children || []) total += countDescendants(child);
  return total;
}

function setIfChanged(node, property, value) {
  if (node[property] !== value) node[property] = value;
}

function setAttrIfChanged(node, name, value) {
  const text = String(value);
  if (typeof node.getAttribute === 'function' && node.getAttribute(name) === text) return;
  node.setAttribute(name, text);
}

/**
 * Mount the learning/profile dialog on the shared panel host. Every mutation
 * goes through a host intent port to the injected service; buttons are native
 * `type="button"` controls, sliders are labelled native range inputs, restore/
 * new-profile/style-reset/manual apply require an explicit second confirmation
 * click with the epoch/progression warning, and the panel never installs
 * global listeners or reads while closed.
 */
export function createLearningPanel(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createLearningPanel requires { host, service }');
  const { host, service } = options;
  if (!host || typeof host.createPanel !== 'function') {
    throw new TypeError('createLearningPanel requires a panel host (createPanel)');
  }
  if (!service || typeof service.read !== 'function' || typeof service.restore !== 'function'
    || typeof service.newProfile !== 'function' || typeof service.resetStyle !== 'function'
    || typeof service.stageManualValue !== 'function' || typeof service.applyManualTuning !== 'function'
    || typeof service.cancelManualTuning !== 'function') {
    throw new TypeError('createLearningPanel requires the learning UI service');
  }
  let panel = null;
  let confirmation = null;
  let newProfileValue = null;
  let localListeners = [];
  const buttonRefs = {
    restore: new Map(),
    newProfile: null,
    resetStyle: null,
    applyManual: null,
  };
  const sliderRefs = new Map();
  const domStats = {
    updates: 0,
    rejected: 0,
    stale: 0,
    rows: 0,
    elements: 0,
  };

  function cleanupLocalListeners() {
    for (const [element, type, handler] of localListeners) {
      if (element && typeof element.removeEventListener === 'function') {
        element.removeEventListener(type, handler);
      }
    }
    localListeners = [];
  }

  function addLocalListener(element, type, handler) {
    if (!element || typeof element.addEventListener !== 'function') return;
    element.addEventListener(type, handler);
    localListeners.push([element, type, handler]);
  }

  const CONFIRM_LABELS = Object.freeze({
    restore: { idle: 'Restore', confirm: 'Confirm restore' },
    newProfile: { idle: 'Create new profile', confirm: 'Confirm new profile' },
    resetStyle: { idle: 'Reset style', confirm: 'Confirm reset style' },
    manualApply: { idle: 'Apply manual tuning', confirm: 'Confirm MANUAL_TUNING version' },
  });
  const CONFIRM_WARNINGS = Object.freeze({
    restore: 'Profile restore rotates the learning epoch, closes the open segment and invalidates unpublished old-generation jobs. XP, missions and progression are untouched.',
    newProfile: 'New profile creates a new immutable base from catalog defaults and publishes it through the learning-epoch barrier. Existing profile histories stay untouched. XP, missions and progression are untouched.',
    resetStyle: 'Reset style targets the base/system version through a restore barrier without creating a learned version. It rotates the learning epoch, closes the open segment and invalidates unpublished old-generation jobs. XP, missions and progression are untouched.',
    manualApply: 'Applying creates one immutable MANUAL_TUNING version with no evidence and no XP, rotates the learning epoch, closes the open segment and invalidates unpublished old-generation jobs.',
  });

  function syncConfirmationButtons() {
    for (const [versionId, button] of buttonRefs.restore) {
      const isConfirm = confirmation && confirmation.kind === 'restore' && confirmation.target === versionId;
      setIfChanged(button, 'textContent', isConfirm ? CONFIRM_LABELS.restore.confirm : CONFIRM_LABELS.restore.idle);
      setAttrIfChanged(button, 'data-confirming', isConfirm ? 'true' : 'false');
    }
    for (const [kind, refName] of [['newProfile', 'newProfile'], ['resetStyle', 'resetStyle'], ['manualApply', 'applyManual']]) {
      const button = buttonRefs[refName];
      if (!button) continue;
      const isConfirm = confirmation && confirmation.kind === kind;
      setIfChanged(button, 'textContent', isConfirm ? CONFIRM_LABELS[kind].confirm : CONFIRM_LABELS[kind].idle);
      setAttrIfChanged(button, 'data-confirming', isConfirm ? 'true' : 'false');
    }
  }

  function armOrRun(kind, target, intentName, payload) {
    const matches = confirmation
      && confirmation.kind === kind
      && (target === undefined || confirmation.target === target);
    if (!matches) {
      confirmation = { kind, target: target ?? null };
      syncConfirmationButtons();
      if (panel && panel.isOpen) {
        panel.setStatus(`CONFIRM ${kind.toUpperCase()} — ${CONFIRM_WARNINGS[kind]}`);
      }
      return null;
    }
    confirmation = null;
    syncConfirmationButtons();
    return panel.sendIntent(intentName, payload);
  }

  function createNode(doc, tag, settings = {}) {
    const node = doc.createElement(tag);
    if (settings.id) node.id = settings.id;
    if (settings.className) node.className = settings.className;
    if (settings.text !== undefined) node.textContent = String(settings.text);
    if (settings.attrs) {
      for (const [name, value] of Object.entries(settings.attrs)) {
        if (value !== undefined && value !== null && value !== false) node.setAttribute(name, String(value));
      }
    }
    return node;
  }

  function append(parent, ...children) {
    for (const child of children) parent.appendChild(child);
    return parent;
  }

  function sectionTitle(doc, text) {
    return createNode(doc, 'h3', { className: 'settings-section-title', text });
  }

  function infoRow(doc, label, value, attrs = {}) {
    const row = createNode(doc, 'div', { className: 'settings-row learning-row' });
    const labelNode = createNode(doc, 'span', { className: 'settings-label', text: label });
    const valueAttrs = { ...attrs };
    const valueId = valueAttrs.id;
    delete valueAttrs.id;
    const valueNode = createNode(doc, 'b', {
      id: valueId,
      className: 'settings-value',
      text: value,
      attrs: valueAttrs,
    });
    append(row, labelNode, valueNode);
    return row;
  }

  function render(projection, ui) {
    const doc = ui.doc;
    cleanupLocalListeners();
    confirmation = null;
    buttonRefs.restore = new Map();
    buttonRefs.newProfile = null;
    buttonRefs.resetStyle = null;
    buttonRefs.applyManual = null;
    sliderRefs.clear();
    ui.clear();
    if (!projection || !projection.profile || !projection.manual || !projection.explanations) {
      ui.setStatus('Learning projection unavailable');
      return;
    }
    domStats.rejected = projection.explanations.rejectedCount ?? 0;
    domStats.stale = projection.explanations.staleCount ?? 0;
    domStats.rows = Array.isArray(projection.explanations.timeline)
      ? projection.explanations.timeline.length
      : 0;
    const profile = projection.profile;
    const manual = projection.manual;
    const frame = projection.explanations;

    /* ---- Profile summary ---- */
    ui.add(sectionTitle(doc, 'Profile'));
    const summary = createNode(doc, 'div', { className: 'learning-summary', attrs: { 'data-learning-section': 'profile' } });
    summary.appendChild(infoRow(doc, 'Profile id', profile.profileId ?? 'none', {
      id: 'learning-profile-id',
      'data-learning-field': 'profile-id',
      'data-value': profile.profileId ?? '',
    }));
    summary.appendChild(infoRow(doc, 'Active version', profile.missingVersion
      ? 'MISSING_VERSION'
      : (profile.activeVersionId ?? 'MISSING_VERSION'), {
      id: 'learning-active-version',
      'data-learning-field': 'active-version',
      'data-value': profile.activeVersionId ?? 'MISSING_VERSION',
    }));
    summary.appendChild(infoRow(doc, 'Base version', profile.baseVersionId ?? 'MISSING', {
      id: 'learning-base-version',
      'data-learning-field': 'base-version',
      'data-value': profile.baseVersionId ?? '',
    }));
    summary.appendChild(infoRow(doc, 'Learning epoch', String(profile.learningEpoch ?? 'none'), {
      id: 'learning-learning-epoch',
      'data-learning-field': 'learning-epoch',
      'data-value': String(profile.learningEpoch ?? ''),
    }));
    summary.appendChild(infoRow(doc, 'Pending target', profile.pendingTarget
      ? `${profile.pendingTarget.profileId ?? ''}/${profile.pendingTarget.versionId ?? ''} — ${profile.pendingTarget.status ?? 'PENDING'} at tick ${profile.pendingTarget.activateAtTick ?? '?'}`
      : 'none', {
      id: 'learning-pending-target',
      'data-learning-field': 'pending-target',
    }));
    summary.appendChild(infoRow(doc, 'Last applied target', profile.lastAppliedTarget
      ? `${profile.lastAppliedTarget.profileId ?? ''}/${profile.lastAppliedTarget.versionId ?? ''}`
      : 'none', {
      id: 'learning-last-applied',
      'data-learning-field': 'last-applied',
    }));
    summary.appendChild(infoRow(doc, 'Checksum', profile.missingVersion
      ? 'MISSING_VERSION'
      : `${profile.checksum.expected ?? 'null'} (${profile.checksum.ok ? 'verified' : (profile.checksum.code ?? 'unverified')})`, {
      id: 'learning-checksum',
      'data-learning-field': 'checksum',
      'data-checksum-ok': profile.checksum.ok ? 'true' : 'false',
    }));
    if (profile.activeVersion) {
      summary.appendChild(infoRow(doc, 'Version metadata',
        `${profile.activeVersion.origin ?? 'UNKNOWN'} / ${profile.activeVersion.operation ?? 'UNKNOWN'}`
        + ` · parent ${profile.activeVersion.parentVersionId ?? 'none'} · depth ${profile.activeVersion.depth}`
        + ` · engine ${profile.activeVersion.engineVersion ?? '?'} · schema ${profile.activeVersion.schemaVersion ?? '?'}`
        + ` · catalog ${profile.activeVersion.catalogVersion ?? '?'} · units ${profile.activeVersion.units ?? '?'}`,
        { id: 'learning-version-metadata', 'data-learning-field': 'version-metadata' }));
    }
    summary.appendChild(createNode(doc, 'p', {
      className: 'settings-hint learning-warning',
      text: profile.warning,
      attrs: { 'data-learning-warning': 'profile-change' },
    }));
    if (profile.pendingBarrier) {
      summary.appendChild(createNode(doc, 'p', {
        className: 'settings-info',
        text: `Pending barrier ${profile.pendingBarrier.barrierId ?? ''} (${profile.pendingBarrier.path ?? ''}): `
          + `${profile.pendingBarrier.profileId ?? ''}/${profile.pendingBarrier.targetVersionId ?? ''} commits at tick `
          + `${profile.pendingBarrier.resolveAtTick ?? '?'} when simulation advances.`,
        attrs: { id: 'learning-pending-barrier', 'data-learning-field': 'pending-barrier' },
      }));
    }
    ui.add(summary);

    /* ---- Manual tuning sliders ---- */
    ui.add(sectionTitle(doc, 'Manual tuning (MANUAL_TUNING style sliders)'));
    ui.add(createNode(doc, 'p', {
      className: 'settings-hint',
      text: manual.hint,
      attrs: { 'data-learning-section': 'manual-hint' },
    }));
    const draftBaseText = manual.draft
      ? `Draft ${manual.draft.draftId} rev ${manual.draft.revision} bound to ${manual.draft.baseVersionId}`
        + `${manual.draft.stale ? ` — ${manual.draft.staleText}` : ''}`
      : `No draft — slider changes bind to current base ${manual.currentBaseVersionId ?? 'MISSING'}`;
    ui.add(createNode(doc, 'p', {
      className: 'settings-info',
      text: draftBaseText,
      attrs: {
        id: 'learning-draft-base',
        'data-learning-field': 'draft-base',
        'data-stale': manual.draftStale ? 'true' : 'false',
        'data-has-draft': manual.draft ? 'true' : 'false',
      },
    }));
    const manualControls = createNode(doc, 'div', { className: 'learning-inline-controls' });
    const applyButton = ui.button(CONFIRM_LABELS.manualApply.idle, {
      id: 'learning-manual-apply',
      className: 'settings-button learning-manual-apply',
      attributes: { 'data-learning-action': 'apply-manual', 'data-confirming': 'false' },
      onClick: () => armOrRun('manualApply', 'manual-apply', 'applyManualTuning', {}),
    });
    buttonRefs.applyManual = applyButton;
    const cancelButton = ui.button('Cancel draft', {
      id: 'learning-manual-cancel',
      className: 'settings-button learning-manual-cancel',
      attributes: { 'data-learning-action': 'cancel-manual' },
      onClick: () => {
        confirmation = null;
        syncConfirmationButtons();
        panel.sendIntent('cancelManualTuning', {});
      },
    });
    manualControls.appendChild(applyButton);
    manualControls.appendChild(cancelButton);
    ui.add(manualControls);
    const draftDiff = createNode(doc, 'div', {
      className: 'learning-differences',
      attrs: { id: 'learning-draft-differences', 'data-learning-field': 'draft-differences' },
    });
    if (manual.draft && manual.draft.differences.length > 0) {
      for (const difference of manual.draft.differences) {
        draftDiff.appendChild(createNode(doc, 'div', {
          className: 'learning-difference-row',
          text: difference.text,
          attrs: { 'data-learning-key': difference.key, 'data-difference': 'true' },
        }));
      }
    } else {
      draftDiff.appendChild(createNode(doc, 'span', {
        className: 'learning-empty',
        text: 'No staged differences (applying will refuse NO_DIFFERENCES; cancelling will refuse CANCEL_WITHOUT_DIFFERENCES).',
      }));
    }
    ui.add(draftDiff);
    if (manual.pendingApply) {
      ui.add(createNode(doc, 'p', {
        className: 'settings-info',
        text: `MANUAL_TUNING version ${manual.pendingApply.versionId} created — pending epoch commit at tick ${manual.pendingApply.resolveAtTick ?? '?'} (draft ${manual.pendingApply.draftId}).`,
        attrs: { id: 'learning-manual-pending', 'data-learning-field': 'manual-pending' },
      }));
    }
    const sliderList = createNode(doc, 'div', {
      className: 'learning-sliders',
      attrs: { id: 'learning-sliders', 'data-learning-field': 'sliders' },
    });
    for (const slider of manual.sliders) {
      const row = createNode(doc, 'div', {
        className: 'learning-slider-row',
        attrs: {
          'data-learning-slider': slider.key,
          'data-base-value': slider.baseValue,
          'data-staged-value': slider.stagedValue,
          'data-changed': slider.changed ? 'true' : 'false',
        },
      });
      const label = createNode(doc, 'label', {
        className: 'learning-slider-label',
        text: `${slider.role} (${slider.key}) — ${slider.unit}, ${slider.min}…${slider.max}`,
        attrs: { for: slider.sliderId, title: slider.text },
      });
      const input = doc.createElement('input');
      input.setAttribute('type', 'range');
      input.setAttribute('id', slider.sliderId);
      input.setAttribute('min', String(slider.min));
      input.setAttribute('max', String(slider.max));
      input.setAttribute('step', String(slider.step));
      input.setAttribute('aria-label', `${slider.role} (${slider.key}) in ${slider.unit}`);
      input.setAttribute('data-learning-key', slider.key);
      input.className = 'learning-slider-input';
      input.value = String(slider.stagedValue);
      const valueSpan = createNode(doc, 'span', {
        className: 'learning-slider-value',
        id: slider.valueId,
        text: slider.changed ? `${slider.valueText} (base ${slider.baseText})` : slider.valueText,
        attrs: { 'data-learning-key': slider.key, 'data-base-value': slider.baseValue },
      });
      addLocalListener(input, 'input', (event) => {
        const target = event && event.target ? event.target : input;
        const nextValue = Number(target.value);
        if (!Number.isFinite(nextValue)) {
          if (panel && panel.isOpen) panel.setStatus('VALUE_NOT_FINITE');
          target.value = String(slider.stagedValue);
          return;
        }
        const outcome = panel.sendIntent('stageManualValue', { key: slider.key, value: nextValue });
        if (outcome && outcome.ok === true) {
          const staged = outcome.draft && outcome.draft.values
            && Object.prototype.hasOwnProperty.call(outcome.draft.values, slider.key)
            ? outcome.draft.values[slider.key]
            : nextValue;
          const changed = !Object.is(staged, slider.baseValue);
          setIfChanged(valueSpan, 'textContent', changed
            ? `${formatUnitValue(staged, slider.unit)} (base ${formatUnitValue(slider.baseValue, slider.unit)})`
            : formatUnitValue(staged, slider.unit));
          setAttrIfChanged(row, 'data-staged-value', staged);
          setAttrIfChanged(row, 'data-changed', changed ? 'true' : 'false');
        } else {
          target.value = String(slider.stagedValue);
        }
      });
      append(row, label, input, valueSpan);
      sliderList.appendChild(row);
      sliderRefs.set(slider.key, { input, valueSpan, row, slider });
    }
    ui.add(sliderList);

    /* ---- Explanations ---- */
    ui.add(sectionTitle(doc, 'Learning explanations'));
    const explanationsRoot = createNode(doc, 'div', {
      className: 'learning-explanations',
      attrs: {
        id: 'learning-explanations',
        'data-learning-field': 'explanations',
        'data-frame-status': frame.status,
        'data-frame-version-id': frame.versionId ?? '',
        'data-frame-failed': frame.failed ? 'true' : 'false',
        'data-stale-count': frame.staleCount,
        'data-rejected-count': frame.rejectedCount,
      },
    });
    if (!frame.hasExplanations) {
      explanationsRoot.appendChild(createNode(doc, 'p', {
        className: 'learning-empty',
        text: 'No learning explanations yet — closed eligible LEARNING segments will appear here from real pipeline results.',
      }));
    } else {
      const frameNode = createNode(doc, 'p', {
        className: 'settings-info learning-frame-summary',
        text: `Frame: ${frame.summaryText || frame.status}`,
        attrs: {
          id: 'learning-frame-summary',
          'data-frame-status': frame.status,
          'data-frame-version-id': frame.versionId ?? '',
        },
      });
      explanationsRoot.appendChild(frameNode);
      if (frame.rejectedCount > 0) {
        explanationsRoot.appendChild(createNode(doc, 'p', {
          className: 'learning-empty',
          text: `${frame.rejectedCount} malformed explanation snapshot(s) rejected.`,
        }));
      }
      if (frame.staleCount > 0) {
        explanationsRoot.appendChild(createNode(doc, 'p', {
          className: 'learning-empty',
          text: `${frame.staleCount} stale/foreign explanation snapshot(s) shown as ERROR/STALE_JOB; the current result was not replaced.`,
        }));
      }
      const timeline = frame.timeline.slice(0, LEARNING_UI_EXPLANATION_DISPLAY_LIMIT);
      for (let index = 0; index < timeline.length; index += 1) {
        const row = timeline[index];
        const entry = createNode(doc, 'div', {
          className: 'learning-explanation-row',
          attrs: {
            id: `learning-explanation-${index}`,
            'data-explanation-index': index,
            'data-explanation-status': row.status,
            'data-stale': row.stale ? 'true' : 'false',
            'data-version-id': row.versionId ?? '',
            'data-job-key': row.jobKey ?? '',
            'data-published': 'false',
          },
        });
        entry.appendChild(createNode(doc, 'div', {
          className: 'learning-explanation-summary',
          text: `${row.status}${row.jobKey ? ` · ${row.jobKey}` : ''}${row.stale ? ' · STALE_JOB' : ''}`
            + `${row.versionId ? ` · version ${row.versionId}` : ''} — ${row.summaryText}`,
        }));
        if (row.changes.length > 0) {
          const list = createNode(doc, 'div', { className: 'learning-explanation-changes' });
          for (const change of row.changes) {
            list.appendChild(createNode(doc, 'div', {
              className: 'learning-explanation-change',
              text: change.text,
              attrs: {
                'data-change-key': change.key,
                'data-evidence-count': change.evidenceCount,
                'data-confidence': change.confidence,
                'data-unit': change.unit,
              },
            }));
          }
          entry.appendChild(list);
        } else if (row.missingContexts.length > 0) {
          entry.appendChild(createNode(doc, 'div', {
            className: 'learning-explanation-missing',
            text: `Missing contexts: ${row.missingContexts.join(', ')}`,
          }));
        }
        if (row.reason) {
          entry.appendChild(createNode(doc, 'div', {
            className: 'learning-explanation-reason',
            text: `Reason: ${row.reason}${row.detail ? ` — ${row.detail}` : ''}`,
          }));
        }
        explanationsRoot.appendChild(entry);
      }
      if (frame.timeline.length > timeline.length) {
        explanationsRoot.appendChild(createNode(doc, 'p', {
          className: 'learning-empty',
          text: `Showing latest ${timeline.length} of ${frame.timeline.length} explanations.`,
        }));
      }
    }
    ui.add(explanationsRoot);

    /* ---- Version history + restore ---- */
    ui.add(sectionTitle(doc, 'Version history'));
    const historyRoot = createNode(doc, 'div', {
      className: 'learning-history',
      attrs: { id: 'learning-history', 'data-learning-field': 'history' },
    });
    if (profile.missingVersion) {
      historyRoot.appendChild(createNode(doc, 'p', {
        className: 'learning-empty',
        text: 'MISSING_VERSION — no real active profile version exists; no invented profile is shown.',
      }));
    }
    if (profile.history.rows.length === 0) {
      historyRoot.appendChild(createNode(doc, 'p', {
        className: 'learning-empty',
        text: `No profile history for ${profile.profileId ?? 'none'} — ${profile.history.code ?? 'BASE_NOT_FOUND'}.`,
      }));
    } else {
      if (!profile.history.complete && profile.history.code) {
        historyRoot.appendChild(createNode(doc, 'p', {
          className: 'learning-empty',
          text: `Incomplete history: ${profile.history.code}`,
        }));
      }
      for (let index = 0; index < profile.history.rows.length; index += 1) {
        const version = profile.history.rows[index];
        const row = createNode(doc, 'div', {
          className: 'learning-history-row',
          attrs: {
            id: `learning-history-${index}`,
            'data-history-index': index,
            'data-version-id': version.versionId,
            'data-active': version.isActive ? 'true' : 'false',
            'data-pending': version.isPending ? 'true' : 'false',
          },
        });
        row.appendChild(createNode(doc, 'div', {
          className: 'learning-history-summary',
          text: `${version.isActive ? 'ACTIVE · ' : ''}${version.isPending ? 'PENDING · ' : ''}${version.text}`,
        }));
        for (const change of version.changes) {
          row.appendChild(createNode(doc, 'div', {
            className: 'learning-history-change',
            text: change.text,
          }));
        }
        if (version.provenance?.operation) {
          row.appendChild(createNode(doc, 'div', {
            className: 'learning-history-provenance',
            text: `Provenance: ${version.provenance.origin}/${version.provenance.operation}`
              + `${version.provenance.reason ? ` (${version.provenance.reason})` : ''}`
              + `${version.provenance.segmentId ? ` · segment ${version.provenance.segmentId}` : ''}`
              + `${version.provenance.interventionId ? ` · intervention ${version.provenance.interventionId}` : ''}`
              + `${version.sourceSegmentIds.length ? ` · sources ${version.sourceSegmentIds.join(', ')}` : ''}`,
          }));
        }
        const restoreButton = ui.button(CONFIRM_LABELS.restore.idle, {
          id: `learning-restore-${index}`,
          className: 'settings-button learning-restore',
          attributes: {
            'data-learning-restore': 'true',
            'data-version-id': version.versionId,
            'data-confirming': 'false',
          },
          onClick: () => armOrRun('restore', version.versionId, 'restore', { versionId: version.versionId }),
        });
        buttonRefs.restore.set(version.versionId, restoreButton);
        row.appendChild(restoreButton);
        historyRoot.appendChild(row);
      }
    }
    ui.add(historyRoot);

    /* ---- New profile / reset style ---- */
    ui.add(sectionTitle(doc, 'New profile and style reset'));
    const changeControls = createNode(doc, 'div', {
      className: 'learning-profile-controls',
      attrs: { id: 'learning-profile-controls' },
    });
    const newProfileInput = doc.createElement('input');
    newProfileInput.setAttribute('type', 'text');
    newProfileInput.setAttribute('id', 'learning-new-profile-id');
    newProfileInput.setAttribute('aria-label', 'New profile id');
    newProfileInput.setAttribute('placeholder', projection.newProfileSuggestion ?? 'profile:academy:new-1');
    newProfileInput.value = newProfileValue ?? '';
    newProfileInput.className = 'learning-new-profile-input';
    addLocalListener(newProfileInput, 'input', (event) => {
      newProfileValue = event && event.target ? String(event.target.value) : String(newProfileInput.value ?? '');
    });
    changeControls.appendChild(newProfileInput);
    changeControls.appendChild(createNode(doc, 'p', {
      className: 'settings-hint',
      text: 'Use letters, digits, "-" or "_" for a new profile id; ":" is reserved as an identity delimiter for live learning notifications.',
    }));
    const newProfileButton = ui.button(CONFIRM_LABELS.newProfile.idle, {
      id: 'learning-new-profile',
      className: 'settings-button learning-new-profile',
      attributes: { 'data-learning-action': 'new-profile', 'data-confirming': 'false' },
      onClick: () => {
        const result = armOrRun('newProfile', 'new-profile', 'newProfile', {
          profileId: newProfileValue && newProfileValue.trim().length > 0 ? newProfileValue.trim() : undefined,
        });
        if (result && result.ok === true && (result.status === 'PENDING'
          || result.status === 'COMMITTED' || result.status === 'INITIAL_ACTIVATION')) {
          newProfileValue = null;
        }
      },
    });
    buttonRefs.newProfile = newProfileButton;
    const resetButton = ui.button(CONFIRM_LABELS.resetStyle.idle, {
      id: 'learning-reset-style',
      className: 'settings-button learning-reset-style',
      attributes: { 'data-learning-action': 'reset-style', 'data-confirming': 'false' },
      onClick: () => armOrRun('resetStyle', 'reset-style', 'resetStyle', {}),
    });
    buttonRefs.resetStyle = resetButton;
    changeControls.appendChild(newProfileButton);
    changeControls.appendChild(resetButton);
    changeControls.appendChild(createNode(doc, 'p', {
      className: 'settings-hint learning-warning',
      text: CONFIRM_WARNINGS.newProfile,
    }));
    changeControls.appendChild(createNode(doc, 'p', {
      className: 'settings-hint learning-warning',
      text: CONFIRM_WARNINGS.resetStyle,
    }));
    ui.add(changeControls);

    /* ---- Last results / side-effect counters ---- */
    const resultInfo = createNode(doc, 'p', {
      className: 'settings-info learning-last-result',
      attrs: { id: 'learning-last-result', 'data-learning-field': 'last-result' },
    });
    const parts = [];
    if (projection.lastProfileResult) {
      parts.push(`Profile result: ${projection.lastProfileResult.code ?? projection.lastProfileResult.status ?? 'none'}`
        + `${projection.lastProfileResult.versionId ? ` · ${projection.lastProfileResult.versionId}` : ''}`
        + ` · progressionCalls ${projection.lastProfileResult.progressionCalls ?? 0}`
        + ` · xpDelta ${projection.lastProfileResult.xpDelta ?? 0}`);
    }
    if (projection.lastManualResult) {
      parts.push(`Manual result: ${projection.lastManualResult.code ?? projection.lastManualResult.status ?? 'none'}`
        + `${projection.lastManualResult.versionId ? ` · ${projection.lastManualResult.versionId}` : ''}`
        + ` · evidenceWrites ${projection.lastManualResult.evidenceWrites ?? 0}`
        + ` · observationEntries ${projection.lastManualResult.observationEntries ?? 0}`
        + ` · xpDelta ${projection.lastManualResult.xpDelta ?? 0}`
        + ` · progressionCalls ${projection.lastManualResult.progressionCalls ?? 0}`);
    }
    resultInfo.textContent = parts.length ? parts.join(' | ') : 'No profile or manual tuning operation yet.';
    ui.add(resultInfo);

    /* ---- Active version key rows (catalog order) ---- */
    ui.add(sectionTitle(doc, 'Active version parameters'));
    const keyList = createNode(doc, 'div', {
      className: 'learning-key-list',
      attrs: { id: 'learning-key-rows', 'data-learning-field': 'key-rows' },
    });
    for (const row of profile.keyRows) {
      keyList.appendChild(createNode(doc, 'div', {
        className: 'learning-key-row',
        text: row.text,
        attrs: {
          id: `learning-key-${row.key}`,
          'data-key': row.key,
          'data-stage': row.stage,
          'data-origin': row.origin ?? (row.reserved ? 'RESERVED' : ''),
          'data-evidence-status': row.evidenceStatus,
          'data-support-status': row.supportStatus,
        },
      }));
    }
    ui.add(keyList);

    domStats.elements = countDescendants(ui.body);
  }

  const intents = {
    restore(payload) {
      return service.restore(payload && typeof payload === 'object' ? payload : {});
    },
    newProfile(payload) {
      return service.newProfile(payload && typeof payload === 'object' ? payload : {});
    },
    resetStyle(payload) {
      return service.resetStyle(payload && typeof payload === 'object' ? payload : {});
    },
    stageManualValue(payload) {
      return service.stageManualValue(payload && typeof payload === 'object' ? payload : {});
    },
    resetManualKey(payload) {
      if (typeof service.resetManualKey === 'function') {
        return service.resetManualKey(payload && typeof payload === 'object' ? payload : {});
      }
      return { ok: false, code: 'UNKNOWN_INTENT', message: 'resetManualKey is not available' };
    },
    cancelManualTuning() {
      return service.cancelManualTuning();
    },
    applyManualTuning(payload) {
      return service.applyManualTuning(payload && typeof payload === 'object' ? payload : {});
    },
  };

  panel = host.createPanel({
    id: LEARNING_PANEL_ID,
    title: 'Learning & profile',
    description: 'Real learning explanations, immutable profile history, restore/new/style reset and MANUAL_TUNING style sliders. Changes rotate the learning epoch and never touch XP, missions or progression.',
    trigger: false,
    read: (args) => {
      domStats.updates += 1;
      return service.read({ tick: args && args.tick !== null && args.tick !== undefined ? args.tick : undefined });
    },
    render,
    intents,
  });

  function panelStats() {
    const hostStats = panel.stats();
    return freezeOutcome({
      writes: hostStats.renders,
      updates: hostStats.reads,
      skipped: hostStats.skippedClosed + hostStats.unchanged + hostStats.skippedThrottled,
      rejected: domStats.rejected,
      stale: domStats.stale,
      rows: domStats.rows,
      elements: domStats.elements,
      keyListeners: 0,
      globalListeners: 0,
      host: hostStats,
    });
  }

  return Object.freeze({
    id: LEARNING_PANEL_ID,
    panel,
    service,
    confirming() {
      return confirmation ? Object.freeze({ ...confirmation }) : null;
    },
    stats: panelStats,
    dispose() {
      cleanupLocalListeners();
      return panel.dispose();
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Transient notification view (real feed events, bounded DOM writes)         */
/* -------------------------------------------------------------------------- */

/**
 * Mount the transient learning notification region (`role="status"`,
 * `aria-live="polite"`) and project real feed events into at most three rows.
 * Identical state writes nothing, duplicate event ids never rewrite rows, a new
 * state kind/segment may bypass the 10 Hz write cadence while other changes are
 * throttled to 12 fixed ticks, invalid events are counted rejected, foreign or
 * late events are shown discretely as STALE and only a real APPLIED activation
 * payload yields `data-published="true"`.
 */
export function createLearningNotificationView(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createLearningNotificationView options must be a plain object');
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.createElement !== 'function') {
    throw new TypeError('createLearningNotificationView requires a document');
  }
  const source = options.learning || options.source || options.feed || null;
  const listEvents = source && typeof source.listNotifications === 'function'
    ? (tick) => source.listNotifications(tick)
    : source && typeof source.list === 'function'
      ? (tick) => source.list(tick)
      : null;
  if (!listEvents) throw new TypeError('notification view requires a learning loop or feed');
  const refreshTicks = options.refreshTicks === undefined ? LEARNING_UI_REFRESH_TICKS : options.refreshTicks;
  if (!Number.isInteger(refreshTicks) || refreshTicks < LEARNING_UI_REFRESH_TICKS) {
    throw new RangeError(`refreshTicks must be an integer >= ${LEARNING_UI_REFRESH_TICKS} (max 10 Hz)`);
  }
  const getCurrentContext = typeof options.getCurrentContext === 'function'
    ? options.getCurrentContext
    : (source && typeof source.getContext === 'function' ? () => source.getContext() : null);
  const parent = options.parent || doc.body;
  if (!parent || typeof parent.appendChild !== 'function') {
    throw new TypeError('notification view requires a parent DOM element');
  }
  const section = doc.createElement('section');
  section.id = LEARNING_NOTIFICATION_CONTAINER_ID;
  section.className = 'learning-notifications';
  section.setAttribute('role', 'status');
  section.setAttribute('aria-live', 'polite');
  section.setAttribute('aria-atomic', 'false');
  section.setAttribute('data-learning-notifications', 'true');
  section.setAttribute('data-key-listeners', '0');
  section.hidden = true;
  parent.appendChild(section);

  const rowNodes = new Map();
  let renderedRows = [];
  let lastSignature = null;
  let lastWriteTick = null;
  let lastNewestState = null;
  let lastNewestSegmentId = null;
  let disposed = false;
  let lastTick = null;
  let selectionNotified = false;
  const stats = {
    writes: 0,
    updates: 0,
    skipped: 0,
    rejected: 0,
    stale: 0,
    rows: 0,
    elements: 1,
    keyListeners: 0,
  };

  function rowsSignature(rows) {
    return rows.map((row) => `${row.eventId}\u0000${row.state}\u0000${row.published ? '1' : '0'}`
      + `\u0000${row.displayText}\u0000${row.code ?? ''}`
      + `\u0000${row.missingItems.map((item) => `${item.key}:${item.state}:${item.episodeCount}`).join(',')}`).join('\u0001');
  }

  function updateNodeAttributes(node, row) {
    for (const [name, value] of Object.entries(row.dataAttributes)) {
      setAttrIfChanged(node, name, value);
    }
    setAttrIfChanged(node, 'class', 'learning-notification');
  }

  function ensureRowNode(row) {
    let entry = rowNodes.get(row.eventId);
    const rowSig = `${row.displayText}\u0000${rowsSignature([row])}`;
    if (entry && entry.signature === rowSig) {
      updateNodeAttributes(entry.node, row);
      return entry.node;
    }
    if (!entry) {
      const node = doc.createElement('div');
      const symbol = doc.createElement('span');
      symbol.className = 'learning-notification-symbol';
      symbol.setAttribute('aria-hidden', 'true');
      const text = doc.createElement('span');
      text.className = 'learning-notification-text';
      node.appendChild(symbol);
      node.appendChild(text);
      entry = { node, symbol, text, signature: null };
      rowNodes.set(row.eventId, entry);
    }
    updateNodeAttributes(entry.node, row);
    setIfChanged(entry.symbol, 'textContent', row.symbol);
    setIfChanged(entry.text, 'textContent', row.displayText);
    entry.signature = rowSig;
    return entry.node;
  }

  function applyRows(rows) {
    const desiredIds = new Set(rows.map((row) => row.eventId));
    for (const [eventId, entry] of [...rowNodes]) {
      if (desiredIds.has(eventId)) continue;
      if (entry.node.parentNode && typeof entry.node.parentNode.removeChild === 'function') {
        entry.node.parentNode.removeChild(entry.node);
      }
      rowNodes.delete(eventId);
    }
    for (const row of rows) {
      const node = ensureRowNode(row);
      section.appendChild(node);
    }
    section.hidden = rows.length === 0;
    renderedRows = rows;
    stats.rows = rows.length;
    stats.elements = countDescendants(section);
  }

  function snapshot(extra = {}) {
    return freezeOutcome({
      ok: true,
      writes: 0,
      rows: stats.rows,
      elements: stats.elements,
      rejected: stats.rejected,
      stale: stats.stale,
      keyListeners: 0,
      stats: Object.freeze({ ...stats }),
      ...extra,
    });
  }

  function sync(tickArg) {
    if (disposed) return snapshot({ ok: false, code: LEARNING_UI_CODES.DISPOSED });
    if (!isNonNegativeSafeInteger(tickArg)) {
      return snapshot({ ok: false, code: LEARNING_UI_CODES.INVALID_TICK, message: 'tick must be a non-negative safe integer' });
    }
    stats.updates += 1;
    let events;
    try {
      events = listEvents(tickArg);
    } catch {
      return snapshot({ ok: false, code: 'READ_FAILED', message: 'Notification feed read failed' });
    }
    if (!Array.isArray(events)) {
      return snapshot({ ok: false, code: 'READ_FAILED', message: 'Notification feed returned a non-list' });
    }
    const context = getCurrentContext ? getCurrentContext() : null;
    const projected = projectNotificationRows(events, { currentContext: context });
    let rows = projected.rows;
    if (rows.length > LEARNING_UI_MAX_NOTIFICATIONS) {
      rows = rows.slice(rows.length - LEARNING_UI_MAX_NOTIFICATIONS);
    }
    stats.rejected = projected.rejected;
    stats.stale = projected.stale;
    const signature = rowsSignature(rows);
    if (lastSignature === signature || (lastSignature === null && rows.length === 0)) {
      lastSignature = signature;
      stats.skipped += 1;
      return snapshot({ code: LEARNING_UI_CODES.SKIPPED_UNCHANGED, tick: tickArg });
    }
    const newest = rows.length > 0 ? rows[rows.length - 1] : null;
    const kindChanged = Boolean(newest) && (newest.state !== lastNewestState
      || newest.segmentId !== lastNewestSegmentId);
    const due = lastWriteTick === null || tickArg - lastWriteTick >= refreshTicks;
    if (!due && !kindChanged) {
      stats.skipped += 1;
      return snapshot({ code: LEARNING_UI_CODES.SKIPPED_THROTTLED, tick: tickArg });
    }
    applyRows(rows);
    stats.writes += 1;
    lastWriteTick = tickArg;
    lastSignature = signature;
    lastNewestState = newest ? newest.state : null;
    lastNewestSegmentId = newest ? newest.segmentId : null;
    lastTick = tickArg;
    if (!selectionNotified && typeof options.onSound === 'function') {
      selectionNotified = true;
      try { options.onSound(rows.length); } catch { /* optional sound port */ }
    }
    return snapshot({ code: LEARNING_UI_CODES.UPDATED, writes: 1, tick: tickArg });
  }

  function clear() {
    for (const [, entry] of rowNodes) {
      if (entry.node.parentNode && typeof entry.node.parentNode.removeChild === 'function') {
        entry.node.parentNode.removeChild(entry.node);
      }
    }
    rowNodes.clear();
    renderedRows = [];
    lastSignature = null;
    lastWriteTick = null;
    lastNewestState = null;
    lastNewestSegmentId = null;
    section.hidden = true;
    stats.rows = 0;
    stats.elements = countDescendants(section);
    return snapshot({ code: 'CLEARED' });
  }

  function dispose() {
    if (disposed) return snapshot({ code: LEARNING_UI_CODES.DISPOSED });
    clear();
    disposed = true;
    if (section.parentNode && typeof section.parentNode.removeChild === 'function') {
      section.parentNode.removeChild(section);
    }
    return snapshot({ code: LEARNING_UI_CODES.DISPOSED });
  }

  return Object.freeze({
    id: LEARNING_NOTIFICATION_CONTAINER_ID,
    section,
    sync,
    update: sync,
    clear,
    rows: () => Object.freeze(renderedRows.map((row) => row)),
    stats: () => Object.freeze({ ...stats, keyListeners: 0, globalListeners: 0, lastTick }),
    dispose,
    isDisposed: () => disposed,
  });
}

export const createLearningNotifications = createLearningNotificationView;
