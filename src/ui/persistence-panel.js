/**
 * Persistence UI (PBI 344): accessible save/load `.sdasave` and driving-profile
 * export/import/activation dialogs over the shared PBI 336 panel host.
 *
 * Responsibility: project real results from the PBI 342 savefile service and
 * the PBI 343 profile-transfer service (over real repository/profile-store/
 * barrier ports supplied by `src/main.js`), render native accessible controls
 * with explicit preview/confirmation, progress/cancel and real closed code/
 * reason reporting, and expose test handles for export documents.
 * Invariants: never claim "saved" before a durable commit with zero unsaved
 * ticks; export/import UI never claims the browser wrote a file to disk
 * (`claimsBrowserWrite: false`); savefile import requires the exact previewId
 * of the displayed summary; profile import never auto-activates and never
 * changes progress/settings/economy; explicit activation is a separate
 * confirmed action through the real barrier port; panels add zero window/
 * document listeners, do zero reads/renders while closed and refresh open
 * views at most at 10 Hz; no timers, wall clocks or randomness live here
 * (hosts inject `getNowIso`).
 * Contract: projections (`projectDurableSaveStatus`, `projectSavefilePreview`,
 * `projectSavefileExportResult`, `projectSavefileImportResult`,
 * `projectProfileExportResult`, `projectProfilePreview`,
 * `projectProfileImportResult`, `projectActivationResult`),
 * `createSavefileUiService({ savefile, getTick, getDurableStatus?,
 * getReloadScheduled?, setDraft? })`,
 * `createProfileTransferUiService({ transfer, getTick, getNowIso,
 * getProfileId, playerId?, sessionId?, engineVersion?, beforeExport? })`,
 * and `createPersistencePanels({ host, savefileService, profileService })`.
 * Exports: constants, labels, projections, services and panel factory.
 */
import {
  PROFILE_TRANSFER_CODES,
  readProfileExport,
  serializeProfileExportDocument,
} from '../core/profile-transfer.js';
import { SAVEFILE_EXPORT_STEPS, SAVEFILE_IMPORT_STEPS } from '../core/savefile.js';

export const PERSISTENCE_UI_VERSION = '344-persistence-ui-v1';
export const PERSISTENCE_PANEL_IDS = Object.freeze({
  SAVE_GAME: 'save-game',
  LOAD_GAME: 'load-game',
  PROFILE_EXPORT: 'profile-export',
  PROFILE_IMPORT: 'profile-import',
});
/** Pause-menu rows open the dialogs; no dedicated global hotkey or trigger bar button is claimed. */
export const PERSISTENCE_PANEL_HOTKEY = null;
export const PERSISTENCE_UI_TICK_HZ = 120;
export const PERSISTENCE_UI_REFRESH_HZ = 10;
export const PERSISTENCE_UI_REFRESH_TICKS = 12;
export const PERSISTENCE_DOWNLOAD_DISCLAIMER = 'The browser cannot confirm the file reached disk (claimsBrowserWrite: false).';
export const PERSISTENCE_REPLACE_NOTE = 'Loading this savefile replaces the current progress and both sessions. This is a full replacement, not an XP penalty; no rewards are added.';
export const PERSISTENCE_PROFILE_IMPORT_NOTE = 'Importing a profile writes immutable profile versions without activating them. It does NOT change progress, settings, economy or XP. Explicit activation is a separate confirmed step.';
export const PERSISTENCE_PROFILE_DISTINCT_NOTE = 'Profile export is NOT a game save. It contains driving profile versions and aggregate evidence only — no XP, missions, daily progress, settings, economy or company, and telemetry is reference-only by default (no raw telemetry).';

export const PERSISTENCE_UI_CODES = Object.freeze({
  REFRESHED: 'REFRESHED',
  SKIPPED_CLOSED: 'SKIPPED_CLOSED',
  SKIPPED_UNCHANGED: 'SKIPPED_UNCHANGED',
  SKIPPED_THROTTLED: 'SKIPPED_THROTTLED',
  INVALID_TICK: 'INVALID_TICK',
  READ_FAILED: 'READ_FAILED',
  READ_MODEL_UNAVAILABLE: 'READ_MODEL_UNAVAILABLE',
  EXPORT_STARTED: 'EXPORT_STARTED',
  EXPORT_IN_PROGRESS: 'EXPORT_IN_PROGRESS',
  IMPORT_STARTED: 'IMPORT_STARTED',
  IMPORT_IN_PROGRESS: 'IMPORT_IN_PROGRESS',
  PROFILE_EXPORT_STARTED: 'PROFILE_EXPORT_STARTED',
  PROFILE_IMPORT_STARTED: 'PROFILE_IMPORT_STARTED',
  PROFILE_PREVIEW_READY: 'PROFILE_PREVIEW_READY',
  PREVIEW_READY: 'PREVIEW_READY',
  PREVIEW_REQUIRED: 'PREVIEW_REQUIRED',
  PREVIEW_STALE: 'PREVIEW_STALE',
  CANCEL_REQUESTED: 'CANCEL_REQUESTED',
  NO_ACTIVE_JOB: 'NO_ACTIVE_JOB',
  NO_PENDING_ACTIVATION: 'NO_PENDING_ACTIVATION',
  DOWNLOAD_REQUESTED: 'DOWNLOAD_REQUESTED',
  DOWNLOAD_UNAVAILABLE: 'DOWNLOAD_UNAVAILABLE',
  PROFILE_STORE_UNAVAILABLE: 'PROFILE_STORE_UNAVAILABLE',
  DISPOSED: 'DISPOSED',
});

export const PERSISTENCE_PANEL_LABELS = Object.freeze({
  SAVE_GAME_TITLE: 'Save game to file',
  SAVE_GAME_DESCRIPTION: 'Export a complete .sdasave file with real four-step progress and cooperative cancel. This screen shows durable autosave truth: "saved" appears only after a confirmed durable commit with zero unsaved ticks. Export is separate from profile export.',
  LOAD_GAME_TITLE: 'Load game from file',
  LOAD_GAME_DESCRIPTION: 'Select or paste a .sdasave file, inspect the validated preview summary, then explicitly confirm replacement of the exact preview shown. Loading replaces current progress without an XP penalty and never adds rewards.',
  PROFILE_EXPORT_TITLE: 'Export profile',
  PROFILE_EXPORT_DESCRIPTION: 'Export driving profile versions with aggregate evidence and reference-only telemetry. Profile export is visibly distinct from saving the whole game: it contains no XP, missions, daily, settings, economy or raw telemetry by default.',
  PROFILE_IMPORT_TITLE: 'Import profile',
  PROFILE_IMPORT_DESCRIPTION: 'Validate and preview a profile export, import immutable versions without activating them, and explicitly confirm activation through the learning-epoch barrier. Import never changes progress, settings or economy.',
  SAVE_GAME_ACTION: 'Save game to file',
  LOAD_GAME_ACTION: 'Load game from file',
  PROFILE_EXPORT_ACTION: 'Export profile',
  PROFILE_IMPORT_ACTION: 'Import profile',
  CANCEL_EXPORT: 'Cancel export',
  CANCEL_IMPORT: 'Cancel import',
  PREVIEW_FILE: 'Preview file',
  PREVIEW_PROFILE: 'Preview profile',
  CONFIRM_REPLACE: 'Confirm replace current progress',
  CONFIRM_IMPORT_PROFILE: 'Confirm import profile',
  ARM_REPLACE: 'Load game from file…',
  ARM_PROFILE_IMPORT: 'Import profile versions…',
  CONFIRM_ACTIVATION: 'Confirm activate profile version',
  CANCEL: 'Cancel',
});

const PANEL_ID_SET = new Set(Object.values(PERSISTENCE_PANEL_IDS));
const STAGE_STEPS = Object.freeze({
  EXPORT: SAVEFILE_EXPORT_STEPS,
  IMPORT: SAVEFILE_IMPORT_STEPS,
});
const TRUSTED_BROWSER_FALSE = false;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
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

function errorDetails(error, fallbackCode = 'UI_ERROR') {
  if (error && typeof error === 'object') {
    return {
      code: typeof error.code === 'string' && error.code ? error.code : (typeof error.reason === 'string' && error.reason ? error.reason : fallbackCode),
      reason: typeof error.reason === 'string' && error.reason ? error.reason : null,
      message: typeof error.message === 'string' && error.message ? error.message : String(error),
      path: typeof error.path === 'string' ? error.path : null,
    };
  }
  return { code: fallbackCode, reason: null, message: String(error), path: null };
}

function failureStage(kind, result, lastStep) {
  const steps = kind === 'EXPORT' ? SAVEFILE_EXPORT_STEPS : (kind === 'IMPORT' ? SAVEFILE_IMPORT_STEPS : null);
  const code = typeof result?.code === 'string' ? result.code : null;
  const cancelled = code === 'CANCELLED' || result?.cancelled === true || result?.status === 'CANCELLED';
  if (!steps) return lastStep ?? kind;
  if (kind === 'IMPORT' && code === 'WORLD_PREPARE_FAILED') return 'PREPARE_WORLD';
  if (lastStep === null || lastStep === undefined) return steps[0];
  if (cancelled) return lastStep;
  const index = steps.indexOf(lastStep);
  if (index >= 0 && index + 1 < steps.length) return steps[index + 1];
  return lastStep;
}

function normalizeFailure(result, fallbackStage, lastStep) {
  if (!result || typeof result !== 'object') {
    return {
      code: 'UNKNOWN_REFUSAL',
      reason: null,
      message: 'Operation returned no result',
      path: null,
      stage: failureStage(fallbackStage, result, lastStep),
      tick: null,
      cancelled: false,
      committed: false,
      writes: 0,
      details: null,
    };
  }
  const code = typeof result.code === 'string' && result.code
    ? result.code
    : (result.status === 'CANCELLED' ? 'CANCELLED' : `${fallbackStage}_FAILED`);
  const reason = typeof result.reason === 'string' && result.reason
    ? result.reason
    : (result.details && typeof result.details.reason === 'string' ? result.details.reason : null);
  const message = typeof result.message === 'string' && result.message ? result.message : '';
  const tick = isNonNegativeInt(result.tick)
    ? result.tick
    : (isNonNegativeInt(result.details?.tick) ? result.details.tick : null);
  return {
    code,
    reason,
    message,
    path: typeof result.path === 'string' ? result.path : null,
    stage: typeof result.stage === 'string' && result.stage ? result.stage : failureStage(fallbackStage, result, lastStep),
    tick,
    cancelled: code === 'CANCELLED' || result.cancelled === true || result.status === 'CANCELLED',
    committed: result.committed === true,
    writes: typeof result.writes === 'number' && Number.isFinite(result.writes) ? result.writes : 0,
    details: isPlainObject(result.details) ? result.details : null,
  };
}

function formatFailure(failure) {
  if (!failure) return '';
  const head = failure.reason && failure.reason !== failure.code ? `${failure.code} [${failure.reason}]` : failure.code;
  const stage = failure.stage ? ` · stage ${failure.stage}` : '';
  const tick = failure.tick !== null && failure.tick !== undefined ? ` · tick ${failure.tick}` : '';
  const message = failure.message ? `: ${failure.message}` : '';
  return `${head}${stage}${tick}${message}`;
}

export function formatMicroXp(microXp) {
  if (typeof microXp !== 'number' || !Number.isFinite(microXp)) return 'n/a';
  const exact = Math.trunc(microXp);
  const xp = microXp / 1_000_000;
  return `${exact} micro-XP (${Number.isInteger(xp) ? `${xp} XP` : `${Number(xp.toFixed(3))} XP`})`;
}

export function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return 'n/a';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB (${bytes} B)`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB (${bytes} B)`;
}

function safeIdPart(value) {
  return String(value ?? 'unknown').replace(/[^A-Za-z0-9_-]/g, '_');
}

/* -------------------------------------------------------------------------- */
/* Pure projections                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Project a real PBI 340 autosave status. `displayLabel` is `SAVED` only when
 * `claimsCompletedSave` is true, the reported unsaved tick count is zero and
 * no error is present; otherwise it is `SAVING`, `SAVE_FAILED`,
 * `UNSAVED_TICKS` or `NOT_SAVED_YET` even if the raw label would say SAVED.
 */
export function projectDurableSaveStatus(status) {
  if (!status || typeof status !== 'object') {
    return freezeDeep({
      available: false,
      code: 'STATUS_UNAVAILABLE',
      displayLabel: 'STATUS_UNAVAILABLE',
      claimsSaved: false,
      reportedLabel: null,
      viewPhase: null,
      phase: null,
      tick: null,
      lastSavedTick: null,
      lastSuccessTick: null,
      unsavedTicks: null,
      commitAgeTicks: null,
      nextDueTick: null,
      lastError: null,
      errorText: null,
      suspended: false,
      closed: false,
      source: 'AUTOSAVE',
      note: 'Durable autosave status is unavailable from the host.',
    });
  }
  const tick = isNonNegativeInt(status.tick) ? status.tick : null;
  const lastSavedTick = isNonNegativeInt(status.lastSavedTick) ? status.lastSavedTick : null;
  const unsavedTicks = isNonNegativeInt(status.unsavedTicks)
    ? status.unsavedTicks
    : (tick !== null ? Math.max(0, tick - (lastSavedTick ?? 0)) : null);
  const lastError = status.lastError && typeof status.lastError === 'object'
    ? {
      code: typeof status.lastError.code === 'string' && status.lastError.code ? status.lastError.code : 'SAVE_FAILED',
      message: typeof status.lastError.message === 'string' ? status.lastError.message : '',
      tick: isNonNegativeInt(status.lastError.tick) ? status.lastError.tick : null,
      generation: isNonNegativeInt(status.lastError.generation) ? status.lastError.generation : null,
    }
    : null;
  const viewPhase = typeof status.viewPhase === 'string' ? status.viewPhase : null;
  const phase = typeof status.phase === 'string' ? status.phase : null;
  const reportedLabel = typeof status.label === 'string' ? status.label : null;
  const activeCommit = Boolean(status.committing) || phase === 'COMMITTING' || viewPhase === 'PENDING' || viewPhase === 'CLOSING' || viewPhase === 'CLOSED' && status.closing === true;
  const claimsSaved = status.claimsCompletedSave === true
    && unsavedTicks === 0
    && lastError === null
    && lastSavedTick !== null;
  let displayLabel;
  if (claimsSaved) displayLabel = 'SAVED';
  else if (lastError !== null || viewPhase === 'ERROR') displayLabel = 'SAVE_FAILED';
  else if (activeCommit || phase === 'PREPARING' || phase === 'COMMITTING') displayLabel = 'SAVING';
  else if (lastSavedTick !== null && unsavedTicks !== null && unsavedTicks > 0) displayLabel = 'UNSAVED_TICKS';
  else displayLabel = 'NOT_SAVED_YET';
  const errorText = lastError
    ? `${lastError.code}${lastError.message ? `: ${lastError.message}` : ''}${lastError.tick !== null ? ` (tick ${lastError.tick}${lastError.generation !== null ? `, generation ${lastError.generation}` : ''})` : ''}`
    : null;
  return freezeDeep({
    available: true,
    code: null,
    displayLabel,
    claimsSaved,
    reportedLabel,
    viewPhase,
    phase,
    tick,
    lastSavedTick,
    lastSuccessTick: isNonNegativeInt(status.lastSuccessTick) ? status.lastSuccessTick : null,
    unsavedTicks,
    commitAgeTicks: isNonNegativeInt(status.commitAgeTicks) ? status.commitAgeTicks : null,
    nextDueTick: isNonNegativeInt(status.nextDueTick) ? status.nextDueTick : null,
    intervalTicks: isNonNegativeInt(status.intervalTicks) ? status.intervalTicks : null,
    lastError,
    errorText,
    lastAttempt: isPlainObject(status.lastAttempt) ? {
      tick: isNonNegativeInt(status.lastAttempt.tick) ? status.lastAttempt.tick : null,
      generation: isNonNegativeInt(status.lastAttempt.generation) ? status.lastAttempt.generation : null,
      source: typeof status.lastAttempt.source === 'string' ? status.lastAttempt.source : null,
    } : null,
    committing: isPlainObject(status.committing) ? {
      tick: isNonNegativeInt(status.committing.tick) ? status.committing.tick : null,
      generation: isNonNegativeInt(status.committing.generation) ? status.committing.generation : null,
      source: typeof status.committing.source === 'string' ? status.committing.source : null,
    } : null,
    staged: status.staged && typeof status.staged === 'object' ? {
      tick: isNonNegativeInt(status.staged.tick) ? status.staged.tick : null,
      generation: isNonNegativeInt(status.staged.generation) ? status.staged.generation : null,
    } : null,
    suspended: status.suspended === true,
    closed: status.closed === true,
    source: 'AUTOSAVE',
    note: 'SAVED is shown only when the real durable checkpoint commit succeeded and unsavedTicks is 0.',
  });
}

function projectJobEvents(events) {
  if (!Array.isArray(events)) return [];
  return events
    .filter((event) => event && typeof event === 'object')
    .map((event) => ({
      step: typeof event.step === 'string' ? event.step : null,
      index: isNonNegativeInt(event.index) ? event.index : null,
      fraction: typeof event.fraction === 'number' && Number.isFinite(event.fraction) ? event.fraction : null,
    }));
}

function jobWording(job, kind) {
  if (job.status === 'RUNNING') {
    const step = job.step ? ` · step ${job.step}` : ' · starting';
    const frac = typeof job.fraction === 'number' ? ` · fraction ${job.fraction}` : '';
    return kind === 'EXPORT'
      ? `Preparing file${step}${frac}${job.cancelRequested ? ' · cancel requested (stops at next cooperative boundary)' : ''}`
      : `Importing savefile${step}${frac}${job.cancelRequested ? ' · cancel requested (stops before commit)' : ''}`;
  }
  if (kind === 'EXPORT' && job.status === 'FILE_READY') {
    return `File ready for download. ${PERSISTENCE_DOWNLOAD_DISCLAIMER}`;
  }
  if (kind === 'IMPORT' && job.status === 'IMPORTED') return 'Import committed and published.';
  if (job.status === 'CANCELLED') return `${kind === 'EXPORT' ? 'Export' : 'Import'} cancelled — staging/world discarded; no database changes were committed.`;
  if (job.status === 'FAILED') return `${kind === 'EXPORT' ? 'Export' : 'Import'} failed: ${formatFailure(job.error)}`;
  return `${kind === 'EXPORT' ? 'Export' : 'Import'} idle — no job has run yet.`;
}

function projectJob(job, kind) {
  const steps = kind === 'EXPORT' ? SAVEFILE_EXPORT_STEPS : SAVEFILE_IMPORT_STEPS;
  const status = job ? job.status : 'IDLE';
  const step = job && typeof job.step === 'string' ? job.step : null;
  const fraction = job && typeof job.fraction === 'number' && Number.isFinite(job.fraction) ? job.fraction : null;
  const events = projectJobEvents(job?.events);
  return freezeDeep({
    kind,
    status,
    running: status === 'RUNNING',
    step,
    stepIndex: step ? steps.indexOf(step) : -1,
    fraction,
    indeterminate: status === 'RUNNING' && step === null,
    steps: [...steps],
    events,
    cancelRequested: job?.cancelRequested === true,
    claimsBrowserWrite: TRUSTED_BROWSER_FALSE,
    fileReadyForDownload: kind === 'EXPORT' && status === 'FILE_READY' && job?.claimsBrowserWrite === false,
    error: job?.error ? { ...job.error } : null,
    wording: jobWording({ status, step, fraction, cancelRequested: job?.cancelRequested === true, error: job?.error }, kind),
  });
}

export function projectSavefileExportJob(job) {
  return projectJob(job, 'EXPORT');
}

export function projectSavefileImportJob(job) {
  return projectJob(job, 'IMPORT');
}

export function projectSavefileExportResult(result, options = {}) {
  if (!result || typeof result !== 'object') return null;
  const summary = result.summary && typeof result.summary === 'object' ? result.summary : null;
  return freezeDeep({
    ok: result.ok === true,
    status: typeof result.status === 'string' ? result.status : null,
    code: result.code ?? null,
    reason: result.reason ?? null,
    message: result.ok === true
      ? `File ready for download. ${PERSISTENCE_DOWNLOAD_DISCLAIMER}`
      : (result.message ?? ''),
    fileReadyForDownload: result.fileReadyForDownload === true,
    claimsBrowserWrite: TRUSTED_BROWSER_FALSE,
    writes: typeof result.writes === 'number' ? result.writes : 0,
    filename: typeof result.filename === 'string' ? result.filename : null,
    checksum: typeof result.checksum === 'string' ? result.checksum : null,
    bytes: typeof result.bytes === 'number' && Number.isFinite(result.bytes) ? result.bytes : null,
    sizes: result.sizes && typeof result.sizes === 'object' ? {
      totalBytes: result.sizes.totalBytes ?? null,
      payloadBytes: result.sizes.payloadBytes ?? null,
      capBytes: result.sizes.capBytes ?? null,
    } : null,
    summary: summary ? {
      sessions: Array.isArray(summary.sessions) ? [...summary.sessions] : [],
      tick: summary.tick ?? null,
      createdAt: summary.createdAt ?? null,
      checksum: summary.checksum ?? null,
    } : null,
    launch: result.launch && typeof result.launch === 'object' ? {
      launch: result.launch.launch ?? null,
      paused: result.launch.paused === true,
      mode: result.launch.mode ?? null,
      inputReleased: result.launch.inputReleased === true,
      manualVehicles: result.launch.manualVehicles ?? null,
    } : null,
    job: result.job && typeof result.job === 'object' ? {
      steps: Array.isArray(result.job.steps) ? [...result.job.steps] : [...SAVEFILE_EXPORT_STEPS],
      step: result.job.step ?? null,
      fraction: typeof result.job.fraction === 'number' ? result.job.fraction : null,
      events: projectJobEvents(result.job.events),
    } : null,
    textAvailable: typeof result.text === 'string' && result.text.length > 0,
    textLength: typeof result.text === 'string' ? result.text.length : 0,
    reloadScheduled: options.reloadScheduled === true,
  });
}

export function projectSavefilePreview(preview) {
  if (!preview || typeof preview !== 'object' || preview.ok !== true) return null;
  const summary = isPlainObject(preview.summary) ? preview.summary : {};
  const replaces = isPlainObject(preview.replaces) ? preview.replaces : {};
  const currentState = isPlainObject(replaces.currentState) ? replaces.currentState : null;
  const launch = isPlainObject(preview.launch) ? preview.launch : {};
  const sizes = isPlainObject(preview.sizes) ? preview.sizes : (isPlainObject(summary.sizes) ? summary.sizes : {});
  const xp = isPlainObject(summary.xp) ? summary.xp : {};
  const activeXp = isPlainObject(xp.active) ? xp.active : {};
  const daily = isPlainObject(summary.daily) ? summary.daily : {};
  const dailyBySession = isPlainObject(daily.bySession) ? daily.bySession : {};
  const company = isPlainObject(summary.company) ? summary.company : {};
  const kpi = isPlainObject(summary.kpi) ? summary.kpi : {};
  const profile = isPlainObject(summary.profile) ? summary.profile : {};
  const scenarios = isPlainObject(summary.scenarios) ? summary.scenarios : {};
  const decor = isPlainObject(summary.decor) ? summary.decor : {};
  const replays = isPlainObject(summary.replays) ? summary.replays : {};
  const activeKind = typeof summary.activeSessionKind === 'string'
    ? summary.activeSessionKind
    : (typeof preview.activeSessionKind === 'string' ? preview.activeSessionKind : 'ACADEMY');
  const activeProfile = profile[activeKind] ?? null;
  const activeCompany = company[activeKind] ?? null;
  const activeKpi = kpi[activeKind] ?? null;
  const activeDaily = dailyBySession[activeKind] ?? null;
  const activeDecor = decor[activeKind] ?? null;
  const ticks = isPlainObject(summary.ticks) ? summary.ticks : {};
  const sessions = Array.isArray(summary.sessions) ? [...summary.sessions] : [];
  return freezeDeep({
    ok: true,
    previewId: preview.previewId ?? null,
    checksum: typeof preview.checksum === 'string' ? preview.checksum : (summary.checksum ?? null),
    activeSessionKind: activeKind,
    writes: typeof preview.writes === 'number' ? preview.writes : 0,
    previewWrites: 0,
    confirmationRequired: preview.confirmationRequired === true,
    sessions,
    sessionCount: sessions.length,
    sessionIds: isPlainObject(summary.sessionIds) ? { ...summary.sessionIds } : { ACADEMY: null, CHAOS: null },
    ticks: { ACADEMY: ticks.ACADEMY ?? null, CHAOS: ticks.CHAOS ?? null },
    tick: summary.tick ?? null,
    xp: {
      totalBalanceMicroXp: xp.totalBalanceMicroXp ?? null,
      sumOfBalances: xp.sumOfBalances === true,
      merged: xp.merged === true,
      activeBalanceMicroXp: activeXp.balanceMicroXp ?? null,
      activeLevel: activeXp.level ?? null,
      levels: isPlainObject(xp.levels) ? { ...xp.levels } : { ACADEMY: null, CHAOS: null },
      text: `active balance ${formatMicroXp(activeXp.balanceMicroXp)} · level ${activeXp.level ?? 'n/a'} · summed across sessions ${formatMicroXp(xp.totalBalanceMicroXp)} (never merged)`,
    },
    daily: {
      activeDailyDate: activeDaily?.dailyDate ?? null,
      activeRewardCount: activeDaily?.rewardCount ?? null,
      activeRowCount: activeDaily?.rowCount ?? null,
      totalRewardCount: daily.totalRewardCount ?? null,
      bySession: activeDaily ? { dailyDate: activeDaily.dailyDate ?? null, rowCount: activeDaily.rowCount ?? 0, rewardCount: activeDaily.rewardCount ?? 0 } : null,
      text: activeDaily
        ? `${activeDaily.dailyDate ?? 'n/a'} · ${activeDaily.rewardCount ?? 0} reward(s) · ${activeDaily.rowCount ?? 0} row(s)`
        : 'no daily data',
    },
    company: activeCompany ? {
      present: activeCompany.present === true,
      months: activeCompany.months ?? 0,
      entries: activeCompany.entries ?? 0,
      investments: activeCompany.investments ?? 0,
    } : { present: false, months: 0, entries: 0, investments: 0 },
    kpi: activeKpi ? {
      present: activeKpi.present === true,
      dayBuckets: activeKpi.dayBuckets ?? 0,
      monthBuckets: activeKpi.monthBuckets ?? 0,
    } : { present: false, dayBuckets: 0, monthBuckets: 0 },
    profile: activeProfile ? {
      profileId: activeProfile.profileId ?? null,
      activeVersionId: activeProfile.activeVersionId ?? null,
      baseVersionId: activeProfile.baseVersionId ?? null,
      engineVersion: activeProfile.engineVersion ?? null,
      versionCount: activeProfile.versionCount ?? 0,
    } : null,
    scenarios: {
      activeCount: Number.isSafeInteger(scenarios.bySession?.[activeKind]) ? scenarios.bySession[activeKind] : 0,
      total: scenarios.total ?? 0,
    },
    decor: activeDecor ? {
      present: activeDecor.present === true,
      sessionId: activeDecor.sessionId ?? null,
      worldEpoch: activeDecor.worldEpoch ?? null,
      checksum: activeDecor.checksum ?? null,
    } : { present: false, sessionId: null, worldEpoch: null, checksum: null },
    replays: {
      count: replays.count ?? 0,
      totalDecodedBytes: replays.totalDecodedBytes ?? 0,
      maxCount: replays.maxCount ?? null,
      maxDecodedBytes: replays.maxDecodedBytes ?? null,
    },
    createdAt: summary.createdAt ?? null,
    versions: isPlainObject(summary.versions) ? { ...summary.versions } : null,
    sizes: {
      totalBytes: sizes.totalBytes ?? null,
      payloadBytes: sizes.payloadBytes ?? null,
      capBytes: sizes.capBytes ?? null,
      text: `${formatBytes(sizes.totalBytes)} of ${formatBytes(sizes.capBytes)} cap`,
    },
    launch: {
      launch: launch.launch ?? null,
      paused: launch.paused === true,
      mode: launch.mode ?? null,
      inputReleased: launch.inputReleased === true,
      manualVehicles: launch.manualVehicles ?? null,
      recoveredSegments: Array.isArray(launch.recoveredSegments) ? launch.recoveredSegments.length : 0,
      recoveredSegmentIds: Array.isArray(launch.recoveredSegmentIds) ? [...launch.recoveredSegmentIds] : [],
      jobsRelaunch: Array.isArray(launch.jobs?.relaunch) ? launch.jobs.relaunch.length : (isNonNegativeInt(launch.jobs?.relaunch) ? launch.jobs.relaunch : 0),
      jobsInvalidated: Array.isArray(launch.jobs?.invalidated) ? launch.jobs.invalidated.length : (isNonNegativeInt(launch.jobs?.invalidated) ? launch.jobs.invalidated : 0),
      rewardsReapplied: launch.rewardsReapplied ?? 0,
      offlineTicksCredited: launch.offlineTicksCredited ?? 0,
      xpCreditedOnLaunch: launch.xpCreditedOnLaunch ?? 0,
      dailyReconcile: launch.dailyReconcile ?? null,
      text: `${launch.launch ?? 'PAUSED_AUTO'} · paused=${launch.paused === true} · mode=${launch.mode ?? 'AUTO'} · inputReleased=${launch.inputReleased === true} · manualVehicles=${launch.manualVehicles ?? 0} · rewardsReapplied=${launch.rewardsReapplied ?? 0} · offlineTicksCredited=${launch.offlineTicksCredited ?? 0}`,
    },
    replaces: {
      replacesCurrentProgress: replaces.replacesCurrentProgress === true,
      xpPenalty: replaces.xpPenalty === true,
      confirmationRequired: replaces.confirmationRequired === true,
      message: typeof replaces.message === 'string' ? replaces.message : PERSISTENCE_REPLACE_NOTE,
      currentState: currentState ? {
        sessionId: currentState.sessionId ?? null,
        tick: currentState.tick ?? null,
        generation: currentState.generation ?? null,
        profileId: currentState.profileId ?? null,
        xpBalanceMicroXp: currentState.xpBalanceMicroXp ?? null,
        level: currentState.level ?? null,
        dailyRewardCount: currentState.dailyRewardCount ?? null,
        dailyDate: currentState.dailyDate ?? null,
        economyTick: currentState.economyTick ?? null,
        settlementCount: currentState.settlementCount ?? null,
        economicRevision: currentState.economicRevision ?? null,
      } : null,
    },
    note: PERSISTENCE_REPLACE_NOTE,
  });
}

export function projectSavefileImportResult(result, options = {}) {
  if (!result || typeof result !== 'object') return null;
  const launch = isPlainObject(result.launch) ? result.launch : {};
  const ok = result.ok === true;
  return freezeDeep({
    ok,
    status: result.status ?? (ok ? 'IMPORTED' : 'REJECTED'),
    code: result.code ?? null,
    reason: result.reason ?? null,
    message: typeof result.message === 'string' ? result.message : '',
    committed: result.committed === true,
    durable: result.durable === true,
    crashedAfterCommit: result.crashedAfterCommit === true,
    published: result.published === true,
    publishError: result.publishError ?? null,
    previewId: result.previewId ?? null,
    checksum: result.checksum ?? null,
    activeSessionKind: result.activeSessionKind ?? null,
    sessionKinds: Array.isArray(result.sessionKinds) ? [...result.sessionKinds] : [],
    generation: result.generation ?? null,
    tick: result.tick ?? null,
    xpBalanceMicroXp: result.xpBalanceMicroXp ?? null,
    level: result.level ?? null,
    xpDelta: typeof result.xpDelta === 'number' ? result.xpDelta : null,
    previousXpBalanceMicroXp: result.previousXpBalanceMicroXp ?? null,
    dailyRewardCount: result.dailyRewardCount ?? null,
    previousDailyRewardCount: result.previousDailyRewardCount ?? null,
    dailyRewardCountUnchanged: result.dailyRewardCountUnchanged === true,
    dailyDate: result.dailyDate ?? null,
    settlementCount: result.settlementCount ?? 0,
    economicRevision: result.economicRevision ?? null,
    previousEconomicRevision: result.previousEconomicRevision ?? null,
    economicRevisionUnchanged: result.economicRevisionUnchanged === true,
    writes: typeof result.writes === 'number' ? result.writes : 0,
    rewardsReapplied: result.rewardsReapplied ?? 0,
    offlineTicksCredited: result.offlineTicksCredited ?? 0,
    offlineIncomeMinorUnits: result.offlineIncomeMinorUnits ?? 0,
    replacesCurrentProgress: result.replacesCurrentProgress === true,
    xpPenalty: result.xpPenalty === true,
    launch: {
      launch: launch.launch ?? null,
      paused: launch.paused === true,
      mode: launch.mode ?? null,
      inputReleased: launch.inputReleased === true,
      manualVehicles: launch.manualVehicles ?? null,
      recoveredSegments: Array.isArray(launch.recoveredSegments) ? launch.recoveredSegments.length : 0,
      recoveredSegmentIds: Array.isArray(launch.recoveredSegmentIds) ? [...launch.recoveredSegmentIds] : [],
      jobsRelaunch: Array.isArray(launch.jobs?.relaunch) ? launch.jobs.relaunch.length : (isNonNegativeInt(launch.jobs?.relaunch) ? launch.jobs.relaunch : 0),
      jobsInvalidated: Array.isArray(launch.jobs?.invalidated) ? launch.jobs.invalidated.length : (isNonNegativeInt(launch.jobs?.invalidated) ? launch.jobs.invalidated : 0),
      rewardsReapplied: launch.rewardsReapplied ?? result.rewardsReapplied ?? 0,
      offlineTicksCredited: launch.offlineTicksCredited ?? result.offlineTicksCredited ?? 0,
      text: `${launch.launch ?? 'PAUSED_AUTO'} · paused=${launch.paused === true} · mode=${launch.mode ?? 'AUTO'} · inputReleased=${launch.inputReleased === true} · manualVehicles=${launch.manualVehicles ?? 0}`,
    },
    reloadScheduled: options.reloadScheduled === true,
    claimsBrowserWrite: TRUSTED_BROWSER_FALSE,
    text: ok
      ? `IMPORTED [${result.status ?? 'IMPORTED'}] — xpDelta ${result.xpDelta ?? 0} (previous ${result.previousXpBalanceMicroXp ?? 'null'} → ${result.xpBalanceMicroXp ?? 'null'}), daily reward count ${result.dailyRewardCount ?? 0}${result.dailyRewardCountUnchanged === true ? ' (unchanged)' : ''}, economic revision ${result.economicRevision ?? 'null'}${result.economicRevisionUnchanged === true ? ' (unchanged)' : ''}, launch ${launch.launch ?? 'PAUSED_AUTO'}, reloadScheduled=${options.reloadScheduled === true}`
      : `Import refused: ${formatFailure(normalizeFailure(result, 'IMPORT', result.stage ?? null))} (committed=${result.committed === true}, writes=${result.writes ?? 0})`,
  });
}

export function projectProfileExportResult(result) {
  if (!result || typeof result !== 'object' || result.ok !== true) return null;
  const document = isPlainObject(result.document) ? result.document : null;
  const profile = document && isPlainObject(document.profile) ? document.profile : {};
  const versions = Array.isArray(profile.versions) ? profile.versions : [];
  const aggregates = document && isPlainObject(document.aggregates) ? document.aggregates : {};
  const telemetry = document && isPlainObject(document.telemetry)
    ? document.telemetry
    : (isPlainObject(result.telemetry) ? result.telemetry : { included: false, rawEventCount: 0, segmentIds: [], events: [] });
  const counts = isPlainObject(result.counts) ? result.counts : (isPlainObject(aggregates.counts) ? aggregates.counts : {});
  const checksum = typeof result.checksum === 'string' ? result.checksum : (document?.checksum ?? null);
  const profileId = result.profileId ?? profile.profileId ?? null;
  return freezeDeep({
    ok: true,
    status: result.status ?? 'BUILT',
    profileId,
    engineVersion: result.engineVersion ?? document?.engineVersion ?? null,
    activeVersionId: result.activeVersionId ?? profile.activeVersionId ?? null,
    sourceCategory: profile.sourceCategory ?? null,
    format: document?.format ?? null,
    formatVersion: document?.formatVersion ?? null,
    schemaVersion: document?.schemaVersion ?? null,
    units: document?.units ?? null,
    createdAt: document?.createdAt ?? null,
    checksum,
    counts: {
      versions: counts.versions ?? versions.length,
      baseVersions: counts.baseVersions ?? null,
      derivedVersions: counts.derivedVersions ?? null,
      manualTuningVersions: counts.manualTuningVersions ?? null,
      learningVersions: counts.learningVersions ?? null,
      parameters: counts.parameters ?? null,
      reservedParameters: counts.reservedParameters ?? null,
      sourceSegments: counts.sourceSegments ?? null,
      sourceInterventions: counts.sourceInterventions ?? null,
    },
    versions: versions.map((version) => ({
      versionId: version.versionId ?? null,
      parentVersionId: version.parentVersionId ?? null,
      depth: version.depth ?? null,
      sourceCategory: version.sourceCategory ?? null,
      checksum: version.checksum ?? null,
      changesCount: Array.isArray(version.delta?.changes) ? version.delta.changes.length : 0,
    })),
    aggregates: {
      indicatorsCount: Array.isArray(aggregates.indicators) ? aggregates.indicators.length : 0,
      evidenceCount: Array.isArray(aggregates.evidence) ? aggregates.evidence.length : 0,
      evidenceObservedCount: Array.isArray(aggregates.evidence)
        ? aggregates.evidence.filter((row) => row && row.state !== 'OBSERVED' && row.effectiveCount > 0).length
        : 0,
    },
    telemetry: {
      included: telemetry.included === true,
      rawEventCount: telemetry.rawEventCount ?? 0,
      segmentIdsCount: Array.isArray(telemetry.segmentIds) ? telemetry.segmentIds.length : 0,
      eventsCount: Array.isArray(telemetry.events) ? telemetry.events.length : 0,
      referenceOnly: telemetry.included !== true,
    },
    rawTelemetryIncluded: result.rawTelemetryIncluded === true || telemetry.included === true,
    documentAvailable: document !== null,
    textLength: typeof result.text === 'string' ? result.text.length : 0,
    filename: profileId && checksum
      ? `self-driving-academy-profile-${safeIdPart(profileId)}-${checksum.slice(0, 12)}.json`
      : null,
    distinctFromSavefile: true,
    note: PERSISTENCE_PROFILE_DISTINCT_NOTE,
  });
}

export function projectProfilePreview(validated) {
  if (!validated || typeof validated !== 'object' || validated.ok !== true) return null;
  const profile = isPlainObject(validated.profile) ? validated.profile : {};
  const versions = Array.isArray(validated.versions) ? validated.versions : (Array.isArray(profile.versions) ? profile.versions : []);
  const aggregates = isPlainObject(validated.aggregates) ? validated.aggregates : {};
  const counts = isPlainObject(validated.counts) ? validated.counts : (isPlainObject(aggregates.counts) ? aggregates.counts : {});
  const telemetry = isPlainObject(validated.telemetry) ? validated.telemetry : {};
  const reservedKeys = isPlainObject(validated.reservedKeys) ? validated.reservedKeys : (isPlainObject(profile.reservedKeys) ? profile.reservedKeys : {});
  const reservedValues = Object.values(reservedKeys);
  return freezeDeep({
    ok: true,
    status: validated.status ?? 'VALID',
    profileId: validated.profileId ?? profile.profileId ?? null,
    engineVersion: validated.engineVersion ?? null,
    sourceCategory: validated.sourceCategory ?? profile.sourceCategory ?? null,
    activeVersionId: validated.activeVersionId ?? profile.activeVersionId ?? null,
    playerId: validated.playerId ?? profile.playerId ?? null,
    format: validated.format ?? null,
    formatVersion: validated.formatVersion ?? null,
    schemaVersion: validated.schemaVersion ?? null,
    units: validated.units ?? null,
    createdAt: validated.createdAt ?? null,
    checksum: validated.checksum ?? null,
    counts: {
      versions: counts.versions ?? versions.length,
      baseVersions: counts.baseVersions ?? null,
      derivedVersions: counts.derivedVersions ?? null,
      manualTuningVersions: counts.manualTuningVersions ?? null,
      learningVersions: counts.learningVersions ?? null,
      parameters: counts.parameters ?? null,
      reservedParameters: counts.reservedParameters ?? null,
      sourceSegments: counts.sourceSegments ?? null,
      sourceInterventions: counts.sourceInterventions ?? null,
    },
    versions: versions.map((version) => ({
      versionId: version.versionId ?? null,
      parentVersionId: version.parentVersionId ?? null,
      depth: version.depth ?? null,
      sourceCategory: version.sourceCategory ?? null,
      checksum: version.checksum ?? null,
      provenanceOrigin: version.provenance?.origin ?? null,
      changesCount: Array.isArray(version.delta?.changes) ? version.delta.changes.length : 0,
    })),
    aggregates: {
      indicatorsCount: Array.isArray(aggregates.indicators) ? aggregates.indicators.length : 0,
      evidenceCount: Array.isArray(aggregates.evidence) ? aggregates.evidence.length : 0,
    },
    reservedKeys: {
      count: reservedValues.length,
      allNull: reservedValues.length > 0 && reservedValues.every((value) => value === null),
      nonNullCount: reservedValues.filter((value) => value !== null).length,
    },
    telemetry: {
      included: telemetry.included === true,
      rawEventCount: telemetry.rawEventCount ?? 0,
      segmentIdsCount: Array.isArray(telemetry.segmentIds) ? telemetry.segmentIds.length : 0,
      eventsCount: Array.isArray(telemetry.events) ? telemetry.events.length : 0,
      referenceOnly: telemetry.included !== true,
    },
    note: PERSISTENCE_PROFILE_IMPORT_NOTE,
  });
}

export function projectProfileImportResult(result) {
  if (!result || typeof result !== 'object') return null;
  const ok = result.ok === true;
  const activationValue = result.activation === undefined ? null : result.activation;
  return freezeDeep({
    ok,
    status: result.status ?? (ok ? 'IMPORTED' : 'REJECTED'),
    code: result.code ?? null,
    reason: result.reason ?? null,
    message: typeof result.message === 'string' ? result.message : '',
    path: typeof result.path === 'string' ? result.path : null,
    details: isPlainObject(result.details) ? result.details : null,
    profileId: result.profileId ?? null,
    engineVersion: result.engineVersion ?? null,
    documentChecksum: result.documentChecksum ?? null,
    importedCount: result.importedCount ?? 0,
    existingCount: result.existingCount ?? 0,
    totalVersions: result.totalVersions ?? (Array.isArray(result.versions) ? result.versions.length : 0),
    importedIds: Array.isArray(result.importedIds) ? [...result.importedIds] : [],
    deduplicatedIds: Array.isArray(result.deduplicatedIds) ? [...result.deduplicatedIds] : [],
    rowsWritten: result.rowsWritten ?? 0,
    documentActiveVersionId: result.documentActiveVersionId ?? null,
    activated: result.activated === true,
    activation: activationValue === null ? null : { ...activationValue },
    activationNull: activationValue === null,
    persisted: result.persisted === true,
    versions: Array.isArray(result.versions) ? result.versions.map((version) => ({
      versionId: version?.versionId ?? null,
      parentVersionId: version?.parentVersionId ?? null,
      depth: version?.depth ?? null,
      sourceCategory: version?.sourceCategory ?? null,
      checksum: version?.checksum ?? null,
      provenanceOrigin: version?.provenance?.origin ?? null,
      changesCount: Array.isArray(version?.delta?.changes) ? version.delta.changes.length : 0,
    })) : [],
    note: PERSISTENCE_PROFILE_IMPORT_NOTE,
    text: ok
      ? `Imported profile ${result.profileId ?? 'unknown'}: ${result.importedCount ?? 0} new version(s), ${result.existingCount ?? 0} existing/deduplicated, total ${result.totalVersions ?? 0}; rowsWritten ${result.rowsWritten ?? 0}; activated=${result.activated === true} (${result.activated === true ? 'true' : 'false'}); activation=${activationValue === null ? 'null' : 'present'}. Import never auto-activates; progress, settings and economy are untouched.`
      : `Profile import refused: ${formatFailure(normalizeFailure(result, 'PROFILE_IMPORT', 'IMPORT_PROFILE'))}`,
  });
}

export function projectActivationResult(result) {
  if (!result || typeof result !== 'object') return null;
  const ok = result.ok === true;
  const status = typeof result.status === 'string' ? result.status : (ok ? 'ACCEPTED' : 'REJECTED');
  const pending = status === 'PENDING' || result.pending === true;
  const committed = status === 'COMMITTED' && ok === true;
  const alreadyActive = status === 'ALREADY_ACTIVE' || result.alreadyActive === true;
  const code = result.code ?? (ok ? null : 'IMPORT_BARRIER_REJECTED');
  const reason = result.reason ?? (result.details && typeof result.details.reason === 'string' ? result.details.reason : null);
  const barrierCode = isPlainObject(result.details) && typeof result.details.barrierCode === 'string'
    ? result.details.barrierCode
    : (isPlainObject(result.details) && typeof result.details.storeCode === 'string' ? result.details.storeCode : null);
  const closedSegment = result.closedSegment && typeof result.closedSegment === 'object' ? result.closedSegment : null;
  const openedSegment = result.openedSegment && typeof result.openedSegment === 'object' ? result.openedSegment : null;
  const stale = ['IMPORT_STALE_ACTIVATION', 'IMPORT_ACTIVATION_STALE_TICK', 'IMPORT_TARGET_NOT_FOUND', 'IMPORT_TARGET_MISMATCH'].includes(code);
  const late = code === PROFILE_TRANSFER_CODES.LATE_RESULT || code === PROFILE_TRANSFER_CODES.STALE_GENERATION;
  const barrierRejected = code === PROFILE_TRANSFER_CODES.IMPORT_BARRIER_REJECTED
    || code === PROFILE_TRANSFER_CODES.IMPORT_ACTIVATION_MISSING
    || isPlainObject(result.details) && result.details.barrierCode != null;
  let text;
  if (pending) {
    text = `PENDING [${code ?? 'TICK_NOT_REACHED'}] — ${result.profileId ?? 'unknown'}/${result.versionId ?? 'unknown'} waits for tick boundary ${result.resolveAtTick ?? '?'}. activated=false, persisted=false; no durable activation pointer or epoch was written yet.`;
  } else if (committed) {
    text = `COMMITTED — ${result.profileId ?? 'unknown'}/${result.versionId ?? 'unknown'} active at tick ${result.tick ?? '?'}; learning epoch ${result.previousLearningEpoch ?? '?'} → ${result.learningEpoch ?? '?'}; sequence ${result.sequence ?? '?'}; segment ${closedSegment?.segmentId ?? 'none'} closed PROFILE_CHANGE; ${result.cancelledJobs ?? 0} old-epoch job(s) cancelled; physicalStateUnchanged=${result.physicalStateUnchanged === true}; progressionCalls=${result.progressionCalls ?? 0}. No vehicle teleport.`;
  } else if (alreadyActive) {
    text = `ALREADY_ACTIVE — ${result.profileId ?? 'unknown'}/${result.versionId ?? 'unknown'} is already active; no second barrier opened and nothing was written.`;
  } else if (ok) {
    text = `${status} — ${result.profileId ?? 'unknown'}/${result.versionId ?? 'unknown'}`;
  } else {
    text = `REFUSED [${code}${reason && reason !== code ? ` / ${reason}` : ''}]${barrierCode ? ` barrier=${barrierCode}` : ''}${result.message ? `: ${result.message}` : ''} — activated=false, persisted=false; no durable activation pointer or epoch written.`;
  }
  return freezeDeep({
    ok,
    status,
    code,
    reason,
    message: typeof result.message === 'string' ? result.message : '',
    path: typeof result.path === 'string' ? result.path : null,
    details: isPlainObject(result.details) ? result.details : null,
    pending,
    committed,
    activated: result.activated === true,
    persisted: result.persisted === true,
    alreadyActive,
    stale,
    late,
    barrierRejected,
    barrierCode,
    profileId: result.profileId ?? null,
    versionId: result.versionId ?? null,
    activeVersionId: result.activeVersionId ?? null,
    previousActiveVersionId: result.previousActiveVersionId ?? null,
    learningEpoch: isNonNegativeInt(result.learningEpoch) ? result.learningEpoch : null,
    previousLearningEpoch: isNonNegativeInt(result.previousLearningEpoch) ? result.previousLearningEpoch : null,
    sequence: isNonNegativeInt(result.sequence) ? result.sequence : null,
    tick: isNonNegativeInt(result.tick) ? result.tick : null,
    resolveAtTick: isNonNegativeInt(result.resolveAtTick) ? result.resolveAtTick : null,
    barrierId: result.barrierId ?? null,
    duplicate: result.duplicate === true,
    closedSegmentId: closedSegment?.segmentId ?? null,
    openedSegmentId: openedSegment?.segmentId ?? null,
    cancelledJobs: typeof result.cancelledJobs === 'number' ? result.cancelledJobs : 0,
    invalidatedActivations: typeof result.invalidatedActivations === 'number' ? result.invalidatedActivations : 0,
    physicalStateUnchanged: result.physicalStateUnchanged === true,
    versionMutationViolation: result.versionMutationViolation ?? null,
    progressionCalls: typeof result.progressionCalls === 'number' ? result.progressionCalls : 0,
    text,
  });
}

/* -------------------------------------------------------------------------- */
/* Savefile UI service                                                        */
/* -------------------------------------------------------------------------- */

function idleJob(kind, steps) {
  return {
    kind,
    status: 'IDLE',
    step: null,
    fraction: null,
    steps: [...steps],
    events: [],
    cancelRequested: false,
    claimsBrowserWrite: false,
    error: null,
  };
}

function validTickOrNull(value) {
  return isNonNegativeInt(value) ? value : null;
}

/**
 * UI service over the real PBI 342 savefile service ports. Owns only job/
 * preview UI state; every domain result and closed code comes from the real
 * `exportSavefile`/`preview`/`importSavefile` calls injected by the host.
 */
export function createSavefileUiService(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createSavefileUiService options must be a plain object');
  const savefile = options.savefile ?? null;
  if (savefile !== null && (typeof savefile !== 'object'
    || typeof savefile.exportSavefile !== 'function'
    || typeof savefile.preview !== 'function'
    || typeof savefile.importSavefile !== 'function')) {
    throw new TypeError('savefile port must expose exportSavefile, preview and importSavefile');
  }
  const getTick = typeof options.getTick === 'function' ? options.getTick : () => 0;
  const getDurableStatus = typeof options.getDurableStatus === 'function' ? options.getDurableStatus : null;
  const getReloadScheduled = typeof options.getReloadScheduled === 'function' ? options.getReloadScheduled : null;
  const counters = {
    reads: 0,
    previews: 0,
    exports: 0,
    imports: 0,
    cancelRequests: 0,
    refusals: 0,
    downloads: 0,
  };
  let notifier = null;
  let exportToken = null;
  let importToken = null;
  let exportPromise = null;
  let importPromise = null;
  const state = {
    draftText: '',
    preview: null,
    previewError: null,
    exportJob: idleJob('EXPORT', SAVEFILE_EXPORT_STEPS),
    importJob: idleJob('IMPORT', SAVEFILE_IMPORT_STEPS),
    exportResult: null,
    exportError: null,
    importResult: null,
    importError: null,
  };

  function notify() {
    if (typeof notifier !== 'function') return;
    try { notifier(); } catch { /* observers cannot corrupt UI state */ }
  }

  function currentTick() {
    const value = getTick();
    return isNonNegativeInt(value) ? value : 0;
  }

  function durableStatus() {
    if (!getDurableStatus) return projectDurableSaveStatus(null);
    try {
      return projectDurableSaveStatus(getDurableStatus());
    } catch (error) {
      return projectDurableSaveStatus(null);
    }
  }

  function setNotifier(fn) {
    notifier = typeof fn === 'function' ? fn : null;
    return true;
  }

  function setDraftText(text) {
    state.draftText = typeof text === 'string' ? text : '';
    return freezeDeep({ ok: true, hasDraft: state.draftText.length > 0 });
  }

  function read(args = {}) {
    counters.reads += 1;
    const tick = validTickOrNull(args && args.tick);
    const now = tick !== null ? tick : currentTick();
    return freezeDeep({
      version: PERSISTENCE_UI_VERSION,
      ok: true,
      tick: now,
      serviceAvailable: savefile !== null,
      draftText: state.draftText,
      hasDraft: state.draftText.length > 0,
      previewMatchesDraft: state.preview !== null && state.draftText === state.preview.inputText,
      durable: durableStatus(),
      exportJob: projectJob(state.exportJob, 'EXPORT'),
      exportResult: projectSavefileExportResult(state.exportResult, {
        reloadScheduled: getReloadScheduled ? getReloadScheduled() === true : false,
      }),
      exportError: state.exportError ? { ...state.exportError } : null,
      preview: projectSavefilePreview(state.preview),
      previewError: state.previewError ? { ...state.previewError } : null,
      importJob: projectJob(state.importJob, 'IMPORT'),
      importResult: projectSavefileImportResult(state.importResult, {
        reloadScheduled: getReloadScheduled ? getReloadScheduled() === true : false,
      }),
      importError: state.importError ? { ...state.importError } : null,
      canConfirmImport: state.preview !== null && state.draftText === state.preview.inputText && state.importJob.status !== 'RUNNING',
      writes: 0,
      domainWrites: 0,
      reads: counters.reads,
    });
  }

  function previewText(text) {
    counters.previews += 1;
    const value = typeof text === 'string' ? text : '';
    state.draftText = value;
    if (savefile === null) {
      state.preview = null;
      state.previewError = { code: 'SAVEFILE_SERVICE_UNAVAILABLE', reason: null, message: 'Savefile service is unavailable', path: null, stage: 'PREVIEW', tick: null, cancelled: false, committed: false, writes: 0, details: null };
      notify();
      return { ok: false, code: 'SAVEFILE_SERVICE_UNAVAILABLE', message: state.previewError.message };
    }
    let result;
    try {
      result = savefile.preview(value);
    } catch (error) {
      const details = errorDetails(error, 'PREVIEW_FAILED');
      result = { ok: false, code: details.code, reason: details.reason, message: details.message };
    }
    if (result && result.ok === true) {
      state.preview = {
        ok: true,
        status: 'PREVIEWED',
        inputText: value,
        previewId: result.previewId,
        checksum: result.checksum,
        activeSessionKind: result.activeSessionKind,
        summary: result.summary,
        launch: result.launch,
        sizes: result.sizes,
        replaces: result.replaces,
        confirmationRequired: result.confirmationRequired === true,
        writes: typeof result.writes === 'number' ? result.writes : 0,
      };
      state.previewError = null;
      notify();
      return freezeDeep({
        ok: true,
        code: 'PREVIEW_READY',
        status: 'PREVIEWED',
        previewId: result.previewId,
        checksum: result.checksum,
        writes: 0,
      });
    }
    const failure = normalizeFailure(result, 'PREVIEW', 'PREVIEW');
    counters.refusals += 1;
    state.preview = null;
    state.previewError = failure;
    notify();
    return freezeDeep({
      ok: false,
      code: failure.code,
      reason: failure.reason,
      message: failure.message,
      path: failure.path,
    });
  }

  function startExport() {
    if (state.exportJob.status === 'RUNNING') {
      counters.refusals += 1;
      return freezeDeep({ ok: false, code: 'EXPORT_IN_PROGRESS', status: 'RUNNING', message: 'An export job is already running.' });
    }
    if (savefile === null) {
      counters.refusals += 1;
      return freezeDeep({ ok: false, code: 'SAVEFILE_SERVICE_UNAVAILABLE', message: 'Savefile service is unavailable.' });
    }
    counters.exports += 1;
    const token = { cancelled: false };
    exportToken = token;
    state.exportResult = null;
    state.exportError = null;
    state.exportJob = {
      kind: 'EXPORT',
      status: 'RUNNING',
      step: null,
      fraction: 0,
      steps: [...SAVEFILE_EXPORT_STEPS],
      events: [],
      cancelRequested: false,
      claimsBrowserWrite: false,
      error: null,
    };
    notify();
    let lastStep = null;
    const onProgress = (event) => {
      if (!event || typeof event !== 'object') return;
      if (state.exportJob.status !== 'RUNNING') return;
      if (typeof event.step === 'string') state.exportJob.step = event.step;
      if (typeof event.fraction === 'number' && Number.isFinite(event.fraction)) state.exportJob.fraction = event.fraction;
      state.exportJob.events.push({
        step: typeof event.step === 'string' ? event.step : null,
        index: isNonNegativeInt(event.index) ? event.index : null,
        fraction: typeof event.fraction === 'number' ? event.fraction : null,
      });
      if (event.step !== lastStep) {
        lastStep = event.step;
        notify();
      }
    };
    exportPromise = (async () => {
      let result;
      try {
        result = await savefile.exportSavefile({ onProgress, isCancelled: () => token.cancelled === true });
      } catch (error) {
        const details = errorDetails(error, 'EXPORT_FAILED');
        result = {
          ok: false,
          status: 'REJECTED',
          code: details.code,
          reason: details.reason,
          message: details.message,
          claimsBrowserWrite: false,
          writes: 0,
        };
      }
      if (state.exportJob.status === 'RUNNING') {
        if (result && result.ok === true) {
          state.exportResult = result;
          state.exportJob.status = 'FILE_READY';
          state.exportJob.step = typeof result.job?.step === 'string' ? result.job.step : 'READY';
          state.exportJob.fraction = typeof result.job?.fraction === 'number' ? result.job.fraction : 1;
          if (Array.isArray(result.job?.events) && result.job.events.length >= state.exportJob.events.length) {
            state.exportJob.events = projectJobEvents(result.job.events);
          }
          state.exportJob.claimsBrowserWrite = result.claimsBrowserWrite === false ? false : result.claimsBrowserWrite;
          state.exportJob.error = null;
          state.exportError = null;
        } else if (result && (result.status === 'CANCELLED' || result.cancelled === true || result.code === 'CANCELLED' || token.cancelled)) {
          const failure = normalizeFailure(result, 'EXPORT', lastStep);
          state.exportJob.status = 'CANCELLED';
          state.exportJob.error = failure;
          state.exportError = failure;
          counters.refusals += 1;
        } else {
          const failure = normalizeFailure(result, 'EXPORT', lastStep);
          state.exportJob.status = 'FAILED';
          state.exportJob.error = failure;
          state.exportError = failure;
          counters.refusals += 1;
        }
        notify();
      }
      return result;
    })();
    return freezeDeep({ ok: true, code: 'EXPORT_STARTED', status: 'RUNNING', message: 'Export job started; progress steps update between cooperative phases.' });
  }

  function cancelExport() {
    counters.cancelRequests += 1;
    if (state.exportJob.status !== 'RUNNING') {
      counters.refusals += 1;
      return freezeDeep({ ok: false, code: 'NO_ACTIVE_JOB', message: 'No export job is running.' });
    }
    if (exportToken) exportToken.cancelled = true;
    state.exportJob.cancelRequested = true;
    notify();
    return freezeDeep({ ok: true, code: 'CANCEL_REQUESTED', status: 'RUNNING', message: 'Cancel requested — export stops at the next cooperative phase boundary.' });
  }

  function confirmImport(text, payload = {}) {
    if (state.importJob.status === 'RUNNING') {
      counters.refusals += 1;
      return Promise.resolve(freezeDeep({ ok: false, code: 'IMPORT_IN_PROGRESS', status: 'RUNNING', message: 'An import job is already running.' }));
    }
    const value = typeof text === 'string' ? text : state.draftText;
    state.draftText = value;
    if (savefile === null) {
      counters.refusals += 1;
      return Promise.resolve(freezeDeep({ ok: false, code: 'SAVEFILE_SERVICE_UNAVAILABLE', message: 'Savefile service is unavailable.' }));
    }
    if (state.preview === null) {
      counters.refusals += 1;
      state.importError = {
        code: 'PREVIEW_REQUIRED',
        reason: 'PREVIEW_REQUIRED',
        message: 'Preview the savefile before confirming replacement.',
        path: null,
        stage: 'VALIDATE',
        tick: null,
        cancelled: false,
        committed: false,
        writes: 0,
        details: null,
      };
      notify();
      return Promise.resolve(freezeDeep({
        ok: false,
        code: 'PREVIEW_REQUIRED',
        reason: 'PREVIEW_REQUIRED',
        message: state.importError.message,
      }));
    }
    if (value !== state.preview.inputText) {
      counters.refusals += 1;
      state.importError = {
        code: 'PREVIEW_STALE',
        reason: 'INPUT_CHANGED',
        message: 'The file text changed after preview; preview the current text before confirming.',
        path: null,
        stage: 'VALIDATE',
        tick: null,
        cancelled: false,
        committed: false,
        writes: 0,
        details: null,
      };
      notify();
      return Promise.resolve(freezeDeep({
        ok: false,
        code: 'PREVIEW_STALE',
        reason: 'INPUT_CHANGED',
        message: state.importError.message,
      }));
    }
    if (payload && typeof payload.previewId === 'string' && payload.previewId !== state.preview.previewId) {
      counters.refusals += 1;
      state.importError = {
        code: 'PREVIEW_STALE',
        reason: 'PREVIEW_ID_MISMATCH',
        message: 'Confirmation does not match the displayed preview id.',
        path: null,
        stage: 'VALIDATE',
        tick: null,
        cancelled: false,
        committed: false,
        writes: 0,
        details: null,
      };
      notify();
      return Promise.resolve(freezeDeep({
        ok: false,
        code: 'PREVIEW_STALE',
        reason: 'PREVIEW_ID_MISMATCH',
        message: state.importError.message,
      }));
    }
    counters.imports += 1;
    const token = { cancelled: false };
    importToken = token;
    const previewId = state.preview.previewId;
    state.importResult = null;
    state.importError = null;
    state.importJob = {
      kind: 'IMPORT',
      status: 'RUNNING',
      step: null,
      fraction: 0,
      steps: [...SAVEFILE_IMPORT_STEPS],
      events: [],
      cancelRequested: false,
      claimsBrowserWrite: false,
      error: null,
    };
    notify();
    let lastStep = null;
    const onProgress = (event) => {
      if (!event || typeof event !== 'object') return;
      if (state.importJob.status !== 'RUNNING') return;
      if (typeof event.step === 'string') state.importJob.step = event.step;
      if (typeof event.fraction === 'number' && Number.isFinite(event.fraction)) state.importJob.fraction = event.fraction;
      state.importJob.events.push({
        step: typeof event.step === 'string' ? event.step : null,
        index: isNonNegativeInt(event.index) ? event.index : null,
        fraction: typeof event.fraction === 'number' ? event.fraction : null,
      });
      if (event.step !== lastStep) {
        lastStep = event.step;
        notify();
      }
    };
    importPromise = (async () => {
      let result;
      try {
        result = await savefile.importSavefile(value, {
          previewId,
          confirmed: true,
          onProgress,
          isCancelled: () => token.cancelled === true,
        });
      } catch (error) {
        const details = errorDetails(error, 'SAVE_FAILED');
        result = {
          ok: false,
          status: 'REJECTED',
          code: details.code,
          reason: details.reason,
          message: details.message,
          committed: false,
          writes: 0,
        };
      }
      if (state.importJob.status === 'RUNNING') {
        if (result && result.ok === true) {
          state.importResult = result;
          state.importJob.status = 'IMPORTED';
          state.importJob.step = 'PUBLISH';
          state.importJob.fraction = 1;
          state.importJob.error = null;
          state.importError = null;
        } else if (result && (result.status === 'CANCELLED' || result.cancelled === true || result.code === 'CANCELLED' || token.cancelled)) {
          const failure = normalizeFailure(result, 'IMPORT', lastStep);
          state.importJob.status = 'CANCELLED';
          state.importJob.error = failure;
          state.importError = failure;
          counters.refusals += 1;
        } else {
          const failure = normalizeFailure(result, 'IMPORT', lastStep);
          state.importJob.status = 'FAILED';
          state.importJob.error = failure;
          state.importError = failure;
          if (failure.code === 'PREVIEW_STALE' || failure.code === 'PREVIEW_REQUIRED') state.preview = null;
          counters.refusals += 1;
        }
        notify();
      }
      return result;
    })();
    return importPromise;
  }

  function cancelImport() {
    counters.cancelRequests += 1;
    if (state.importJob.status !== 'RUNNING') {
      counters.refusals += 1;
      return freezeDeep({ ok: false, code: 'NO_ACTIVE_JOB', message: 'No import job is running.' });
    }
    if (importToken) importToken.cancelled = true;
    state.importJob.cancelRequested = true;
    notify();
    return freezeDeep({ ok: true, code: 'CANCEL_REQUESTED', status: 'RUNNING', message: 'Cancel requested — import stops between phases or before commit and discards staging.' });
  }

  function getExportText() {
    return typeof state.exportResult?.text === 'string' ? state.exportResult.text : null;
  }

  function getExportDocument() {
    return state.exportResult?.envelope ?? null;
  }

  function getExportResult() {
    return state.exportResult;
  }

  function getImportResult() {
    return state.importResult;
  }

  function whenIdle() {
    return Promise.all([
      exportPromise ? Promise.resolve(exportPromise).catch(() => null) : Promise.resolve(null),
      importPromise ? Promise.resolve(importPromise).catch(() => null) : Promise.resolve(null),
    ]);
  }

  function stats() {
    return freezeDeep({
      version: PERSISTENCE_UI_VERSION,
      reads: counters.reads,
      previews: counters.previews,
      exports: counters.exports,
      imports: counters.imports,
      cancelRequests: counters.cancelRequests,
      refusals: counters.refusals,
      downloads: counters.downloads,
      activeExport: state.exportJob.status === 'RUNNING',
      activeImport: state.importJob.status === 'RUNNING',
      exportStatus: state.exportJob.status,
      importStatus: state.importJob.status,
      writes: 0,
      domainWrites: 0,
      globalListeners: 0,
      keyListeners: 0,
      timers: 0,
    });
  }

  function recordDownload(outcome) {
    counters.downloads += 1;
    return freezeDeep({ ...outcome, code: outcome.ok ? 'DOWNLOAD_REQUESTED' : 'DOWNLOAD_UNAVAILABLE' });
  }

  return Object.freeze({
    version: PERSISTENCE_UI_VERSION,
    setNotifier,
    setDraftText,
    read,
    previewText,
    startExport,
    cancelExport,
    confirmImport,
    cancelImport,
    whenIdle,
    getExportText,
    getExportDocument,
    getExportResult,
    getImportResult,
    recordDownload,
    stats,
  });
}

/* -------------------------------------------------------------------------- */
/* Profile transfer UI service                                                */
/* -------------------------------------------------------------------------- */

/**
 * UI service over the real PBI 343 profile-transfer service. Profile export
 * never requests raw telemetry; import validates a preview and writes versions
 * without activating; activation is a separate explicit call through the real
 * barrier/store ports with PENDING resolution at a later tick.
 */
export function createProfileTransferUiService(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createProfileTransferUiService options must be a plain object');
  const transfer = options.transfer ?? null;
  if (transfer !== null && (typeof transfer !== 'object'
    || typeof transfer.exportProfile !== 'function'
    || typeof transfer.importProfile !== 'function'
    || typeof transfer.activateImportedProfile !== 'function')) {
    throw new TypeError('profile transfer port must expose exportProfile, importProfile and activateImportedProfile');
  }
  const getTick = typeof options.getTick === 'function' ? options.getTick : () => 0;
  if (typeof options.getNowIso !== 'function') throw new TypeError('createProfileTransferUiService requires getNowIso');
  const getNowIso = options.getNowIso;
  const getProfileId = typeof options.getProfileId === 'function' ? options.getProfileId : () => null;
  const engineVersion = typeof options.engineVersion === 'string' && options.engineVersion ? options.engineVersion : null;
  const playerId = typeof options.playerId === 'string' && options.playerId ? options.playerId : null;
  const sessionId = typeof options.sessionId === 'string' && options.sessionId ? options.sessionId : null;
  const beforeExport = typeof options.beforeExport === 'function' ? options.beforeExport : null;
  const readExportFn = typeof options.readProfileExport === 'function' ? options.readProfileExport : readProfileExport;
  const serializeFn = typeof options.serializeProfileExportDocument === 'function'
    ? options.serializeProfileExportDocument
    : serializeProfileExportDocument;
  const counters = {
    reads: 0,
    exports: 0,
    previews: 0,
    imports: 0,
    activations: 0,
    refusals: 0,
  };
  let notifier = null;
  let exportPromise = null;
  let importPromise = null;
  const state = {
    draftText: '',
    exportJob: { status: 'IDLE', error: null },
    exportResult: null,
    exportError: null,
    importJob: { status: 'IDLE', error: null },
    importPreview: null,
    importPreviewError: null,
    importResult: null,
    importError: null,
    pendingActivation: null,
    lastActivationResult: null,
    lastActivationError: null,
  };

  function notify() {
    if (typeof notifier !== 'function') return;
    try { notifier(); } catch { /* observers cannot corrupt UI state */ }
  }

  function currentTick() {
    const value = getTick();
    return isNonNegativeInt(value) ? value : 0;
  }

  function storeUnavailable() {
    return freezeDeep({
      ok: false,
      status: 'REJECTED',
      code: 'PROFILE_STORE_UNAVAILABLE',
      reason: 'PROFILE_STORE_UNAVAILABLE',
      message: 'Profile transfer store/barrier ports are unavailable.',
      activated: false,
      activation: null,
      persisted: false,
    });
  }

  function setNotifier(fn) {
    notifier = typeof fn === 'function' ? fn : null;
    return true;
  }

  function setDraftText(text) {
    state.draftText = typeof text === 'string' ? text : '';
    return freezeDeep({ ok: true, hasDraft: state.draftText.length > 0 });
  }

  function read(args = {}) {
    counters.reads += 1;
    const tickArg = validTickOrNull(args && args.tick);
    const tick = tickArg !== null ? tickArg : currentTick();
    const pending = state.pendingActivation;
    return freezeDeep({
      version: PERSISTENCE_UI_VERSION,
      ok: true,
      tick,
      profileId: getProfileId(),
      engineVersion,
      storeAvailable: transfer !== null,
      draftText: state.draftText,
      hasDraft: state.draftText.length > 0,
      previewMatchesDraft: state.importPreview !== null && state.draftText === state.importPreview.inputText,
      exportJob: {
        status: state.exportJob.status,
        running: state.exportJob.status === 'RUNNING',
        error: state.exportJob.error ? { ...state.exportJob.error } : null,
      },
      exportResult: projectProfileExportResult(state.exportResult),
      exportError: state.exportError ? { ...state.exportError } : null,
      importJob: {
        status: state.importJob.status,
        running: state.importJob.status === 'RUNNING',
        error: state.importJob.error ? { ...state.importJob.error } : null,
      },
      importPreview: projectProfilePreview(state.importPreview ? state.importPreview.validated : null),
      importPreviewError: state.importPreviewError ? { ...state.importPreviewError } : null,
      importResult: projectProfileImportResult(state.importResult),
      importError: state.importError ? { ...state.importError } : null,
      canConfirmImport: state.importPreview !== null
        && state.draftText === state.importPreview.inputText
        && state.importJob.status !== 'RUNNING',
      activation: {
        pending: pending ? { ...pending } : null,
        canResolvePending: pending !== null && tick >= (pending.resolveAtTick ?? 0),
        lastResult: projectActivationResult(state.lastActivationResult),
        lastError: state.lastActivationError ? { ...state.lastActivationError } : null,
      },
      writes: 0,
      domainWrites: 0,
    });
  }

  function exportProfile() {
    if (state.exportJob.status === 'RUNNING') {
      counters.refusals += 1;
      return Promise.resolve(freezeDeep({ ok: false, code: 'EXPORT_IN_PROGRESS', message: 'Profile export is already running.' }));
    }
    if (transfer === null) {
      counters.refusals += 1;
      return Promise.resolve(storeUnavailable());
    }
    counters.exports += 1;
    state.exportJob = { status: 'RUNNING', error: null };
    state.exportResult = null;
    state.exportError = null;
    notify();
    exportPromise = (async () => {
      if (beforeExport) {
        try { await beforeExport(); } catch { /* real transfer read surfaces any store refusal */ }
      }
      let result;
      try {
        const profileId = getProfileId();
        const createdAt = getNowIso();
        result = await transfer.exportProfile({
          profileId,
          createdAt,
          ...(playerId ? { playerId } : {}),
        });
      } catch (error) {
        const details = errorDetails(error, 'EXPORT_FAILED');
        result = { ok: false, status: 'REJECTED', code: details.code, reason: details.reason, message: details.message };
      }
      if (result && result.ok === true) {
        let text = null;
        try { text = serializeFn(result.document); } catch { text = null; }
        state.exportResult = text === null ? result : { ...result, text };
        state.exportJob = { status: 'READY', error: null };
        state.exportError = null;
      } else {
        const failure = normalizeFailure(result, 'PROFILE_EXPORT', 'EXPORT_PROFILE');
        state.exportError = failure;
        state.exportJob = { status: 'FAILED', error: failure };
        state.exportResult = null;
        counters.refusals += 1;
      }
      notify();
      return result;
    })();
    return exportPromise;
  }

  function previewImport(text) {
    counters.previews += 1;
    const value = typeof text === 'string' ? text : '';
    state.draftText = value;
    let validated;
    try {
      validated = readExportFn(value, {
        ...(engineVersion ? { engineVersion } : {}),
        ...(playerId ? { playerId } : {}),
      });
    } catch (error) {
      const details = errorDetails(error, 'PROFILE_PREVIEW_FAILED');
      validated = { ok: false, code: details.code, reason: details.reason, message: details.message };
    }
    if (validated && validated.ok === true) {
      state.importPreview = { inputText: value, validated };
      state.importPreviewError = null;
      notify();
      return freezeDeep({
        ok: true,
        code: 'PROFILE_PREVIEW_READY',
        status: validated.status ?? 'VALID',
        profileId: validated.profileId ?? null,
        checksum: validated.checksum ?? null,
        counts: validated.counts ?? null,
      });
    }
    const failure = normalizeFailure(validated, 'PROFILE_PREVIEW', 'PREVIEW_PROFILE');
    counters.refusals += 1;
    state.importPreview = null;
    state.importPreviewError = { ...failure, path: failure.path ?? (typeof validated?.path === 'string' ? validated.path : null) };
    notify();
    return freezeDeep({
      ok: false,
      code: failure.code,
      reason: failure.reason,
      message: failure.message,
      path: state.importPreviewError.path,
    });
  }

  function confirmImport(text) {
    if (state.importJob.status === 'RUNNING') {
      counters.refusals += 1;
      return Promise.resolve(freezeDeep({ ok: false, code: 'IMPORT_IN_PROGRESS', message: 'Profile import is already running.' }));
    }
    if (transfer === null) {
      counters.refusals += 1;
      return Promise.resolve(storeUnavailable());
    }
    const value = typeof text === 'string' ? text : state.draftText;
    state.draftText = value;
    if (state.importPreview === null) {
      counters.refusals += 1;
      state.importError = {
        code: 'PREVIEW_REQUIRED',
        reason: 'PREVIEW_REQUIRED',
        message: 'Preview the profile export before confirming import.',
        path: null,
        stage: 'PREVIEW_PROFILE',
        tick: null,
        cancelled: false,
        committed: false,
        writes: 0,
        details: null,
      };
      notify();
      return Promise.resolve(freezeDeep({
        ok: false,
        status: 'REJECTED',
        code: 'PREVIEW_REQUIRED',
        reason: 'PREVIEW_REQUIRED',
        message: state.importError.message,
      }));
    }
    if (value !== state.importPreview.inputText) {
      counters.refusals += 1;
      state.importError = {
        code: 'PREVIEW_STALE',
        reason: 'INPUT_CHANGED',
        message: 'Profile text changed after preview; preview the current text before confirming.',
        path: null,
        stage: 'PREVIEW_PROFILE',
        tick: null,
        cancelled: false,
        committed: false,
        writes: 0,
        details: null,
      };
      notify();
      return Promise.resolve(freezeDeep({
        ok: false,
        status: 'REJECTED',
        code: 'PREVIEW_STALE',
        reason: 'INPUT_CHANGED',
        message: state.importError.message,
      }));
    }
    counters.imports += 1;
    state.importJob = { status: 'RUNNING', error: null };
    state.importResult = null;
    state.importError = null;
    notify();
    importPromise = (async () => {
      let result;
      try {
        result = await transfer.importProfile(state.importPreview.inputText, {
          ...(engineVersion ? { engineVersion } : {}),
          ...(playerId ? { playerId } : {}),
        });
      } catch (error) {
        const details = errorDetails(error, 'IMPORT_WRITE_FAILED');
        result = { ok: false, status: 'FAILED', code: details.code, reason: details.reason, message: details.message, activated: false, activation: null, persisted: false };
      }
      if (result && result.ok === true) {
        state.importResult = result;
        state.importJob = { status: 'IMPORTED', error: null };
        state.importError = null;
        state.pendingActivation = null;
        state.lastActivationResult = null;
        state.lastActivationError = null;
      } else {
        const failure = normalizeFailure(result, 'PROFILE_IMPORT', 'IMPORT_PROFILE');
        state.importError = failure;
        state.importJob = { status: 'FAILED', error: failure };
        state.importResult = null;
        counters.refusals += 1;
      }
      notify();
      return result;
    })();
    return importPromise;
  }

  async function activateProfile(request = {}) {
    if (transfer === null) {
      counters.refusals += 1;
      return storeUnavailable();
    }
    counters.activations += 1;
    const profileId = request.profileId;
    const versionId = request.versionId;
    const tick = validTickOrNull(request.tick) !== null ? request.tick : currentTick();
    let result;
    try {
      result = await transfer.activateImportedProfile({
        profileId,
        versionId,
        tick,
        ...(playerId ? { playerId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(request.pinnedBarrier === true ? { pinnedBarrier: true } : {}),
      });
    } catch (error) {
      const details = errorDetails(error, 'IMPORT_BARRIER_REJECTED');
      result = { ok: false, status: 'REJECTED', code: details.code, reason: details.reason, message: details.message, activated: false, activation: null, persisted: false };
    }
    if (result && result.ok === true && result.status === 'PENDING') {
      state.pendingActivation = {
        profileId: profileId ?? result.profileId ?? null,
        versionId: versionId ?? result.versionId ?? null,
        tick,
        resolveAtTick: isNonNegativeInt(result.resolveAtTick) ? result.resolveAtTick : tick + 1,
        barrierId: result.barrierId ?? null,
        code: result.code ?? 'TICK_NOT_REACHED',
        duplicate: result.duplicate === true,
      };
      state.lastActivationResult = result;
      state.lastActivationError = null;
    } else if (result && result.ok === true) {
      state.pendingActivation = null;
      state.lastActivationResult = result;
      state.lastActivationError = null;
    } else {
      const failure = normalizeFailure(result, 'ACTIVATION', 'ACTIVATION');
      state.lastActivationError = failure;
      state.lastActivationResult = result ?? null;
      if (failure.code !== 'TICK_NOT_REACHED') state.pendingActivation = null;
      counters.refusals += 1;
    }
    notify();
    return result;
  }

  function resolvePendingActivation() {
    if (state.pendingActivation === null) {
      counters.refusals += 1;
      return Promise.resolve(freezeDeep({
        ok: false,
        status: 'REJECTED',
        code: 'NO_PENDING_ACTIVATION',
        reason: 'NO_PENDING_ACTIVATION',
        message: 'No profile activation is pending resolution.',
      }));
    }
    const pending = state.pendingActivation;
    return activateProfile({
      profileId: pending.profileId,
      versionId: pending.versionId,
      tick: currentTick(),
    });
  }

  function getExportText() {
    return typeof state.exportResult?.text === 'string' ? state.exportResult.text : null;
  }

  function getExportDocument() {
    return state.exportResult?.document ?? null;
  }

  function getExportResult() {
    return state.exportResult;
  }

  function getImportResult() {
    return state.importResult;
  }

  function whenIdle() {
    return Promise.all([
      exportPromise ? Promise.resolve(exportPromise).catch(() => null) : Promise.resolve(null),
      importPromise ? Promise.resolve(importPromise).catch(() => null) : Promise.resolve(null),
    ]);
  }

  function stats() {
    return freezeDeep({
      version: PERSISTENCE_UI_VERSION,
      reads: counters.reads,
      exports: counters.exports,
      previews: counters.previews,
      imports: counters.imports,
      activations: counters.activations,
      refusals: counters.refusals,
      activeExport: state.exportJob.status === 'RUNNING',
      activeImport: state.importJob.status === 'RUNNING',
      pendingActivation: state.pendingActivation ? { ...state.pendingActivation } : null,
      writes: 0,
      domainWrites: 0,
      progressWrites: 0,
      settingsWrites: 0,
      economyWrites: 0,
      globalListeners: 0,
      keyListeners: 0,
      timers: 0,
    });
  }

  return Object.freeze({
    version: PERSISTENCE_UI_VERSION,
    setNotifier,
    setDraftText,
    read,
    exportProfile,
    previewImport,
    confirmImport,
    activateProfile,
    resolvePendingActivation,
    whenIdle,
    getExportText,
    getExportDocument,
    getExportResult,
    getImportResult,
    stats,
  });
}

/* -------------------------------------------------------------------------- */
/* DOM helpers and panel rendering                                            */
/* -------------------------------------------------------------------------- */

function createNode(doc, tag, settings = {}) {
  const node = doc.createElement(tag);
  if (settings.id) node.id = settings.id;
  if (settings.className) node.className = settings.className;
  if (settings.text !== undefined) node.textContent = String(settings.text);
  if (settings.value !== undefined) node.value = String(settings.value);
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

function section(doc, title, attrs = {}) {
  const node = createNode(doc, 'section', { className: 'persistence-section', attrs });
  node.appendChild(createNode(doc, 'h3', { className: 'persistence-section-title', text: title }));
  return node;
}

function line(doc, text, attrs = {}) {
  const resolved = attrs && attrs.attrs && typeof attrs.attrs === 'object' ? attrs.attrs : attrs;
  return createNode(doc, 'p', { className: 'persistence-line', text, attrs: resolved });
}

function alertBox(doc, id, failure, prefix = 'Error') {
  const node = createNode(doc, 'div', {
    id,
    className: 'persistence-error',
    attrs: {
      role: 'alert',
      'aria-live': 'assertive',
      'data-error-code': failure?.code ?? '',
      'data-error-reason': failure?.reason ?? '',
      'data-error-stage': failure?.stage ?? '',
      'data-error-tick': failure?.tick ?? '',
    },
  });
  node.appendChild(line(doc, `${prefix}: ${formatFailure(failure)}`));
  if (failure?.path) node.appendChild(line(doc, `Path: ${failure.path}`));
  if (failure?.details && isPlainObject(failure.details) && Object.keys(failure.details).length > 0) {
    const detailBits = [];
    for (const [key, value] of Object.entries(failure.details)) {
      if (value === null || value === undefined) continue;
      if (typeof value === 'object') continue;
      detailBits.push(`${key}=${String(value)}`);
    }
    if (detailBits.length > 0) node.appendChild(line(doc, `Details: ${detailBits.join(' · ')}`));
  }
  if (failure && failure.committed === false) {
    node.appendChild(line(doc, `committed=false · writes=${failure.writes ?? 0} — no database changes were committed.`));
  }
  return node;
}

function downloadText(doc, filename, text, mime) {
  try {
    if (typeof Blob !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return { ok: false, reason: 'DOWNLOAD_UNAVAILABLE', message: 'Browser download API is unavailable.' };
    }
    if (!doc || typeof doc.createElement !== 'function' || !doc.body) {
      return { ok: false, reason: 'DOWNLOAD_UNAVAILABLE', message: 'Document is unavailable.' };
    }
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const anchor = doc.createElement('a');
    anchor.setAttribute('href', url);
    anchor.setAttribute('download', filename);
    anchor.setAttribute('rel', 'noopener');
    anchor.hidden = true;
    doc.body.appendChild(anchor);
    if (typeof anchor.click === 'function') anchor.click();
    if (anchor.parentNode && typeof anchor.parentNode.removeChild === 'function') anchor.parentNode.removeChild(anchor);
    if (typeof URL.revokeObjectURL === 'function') {
      Promise.resolve().then(() => { try { URL.revokeObjectURL(url); } catch { /* best effort */ } });
    }
    return { ok: true, reason: 'DOWNLOAD_REQUESTED', message: 'Download requested. The browser cannot confirm the file reached disk (claimsBrowserWrite: false).' };
  } catch (error) {
    const details = errorDetails(error, 'DOWNLOAD_UNAVAILABLE');
    return { ok: false, reason: details.code, message: details.message };
  }
}

function safeFocus(node) {
  if (node && typeof node.focus === 'function' && node.disabled !== true && node.hidden !== true) {
    try { node.focus(); } catch { /* focus is best effort */ }
  }
}

function createPanelHelpers(wrapper, panelRef, service) {
  const local = { listeners: [] };
  function cleanupListeners() {
    for (const [element, type, handler] of local.listeners) {
      if (element && typeof element.removeEventListener === 'function') element.removeEventListener(type, handler);
    }
    local.listeners.length = 0;
  }
  function addLocalListener(element, type, handler) {
    if (!element || typeof element.addEventListener !== 'function') return;
    element.addEventListener(type, handler);
    local.listeners.push([element, type, handler]);
  }
  function refresh() {
    const panel = panelRef();
    if (!panel || !panel.isOpen) return null;
    const nextTick = (wrapper._lastTick ?? 0) + PERSISTENCE_UI_REFRESH_TICKS;
    wrapper._lastTick = nextTick;
    return panel.refresh(nextTick);
  }
  return { cleanupListeners, addLocalListener, refresh };
}

function wireServiceNotifier(service, entries) {
  if (!service || typeof service.setNotifier !== 'function') return;
  const helperMap = new Map();
  for (const [wrapper, panelRef] of entries) {
    helperMap.set(wrapper, createPanelHelpers(wrapper, panelRef, service));
    wrapper._helpers = helperMap.get(wrapper);
  }
  service.setNotifier(() => {
    for (const [wrapper, panelRef] of entries) {
      const panel = panelRef();
      if (!panel || !panel.isOpen) continue;
      helperMap.get(wrapper).refresh();
    }
  });
}

/* ---- Save game panel ---------------------------------------------------- */

function renderSaveGamePanel(projection, ui, wrapper, panelRef, service) {
  const doc = ui.doc;
  wrapper._helpers.cleanupListeners();
  ui.clear();
  if (!projection || projection.ok !== true) {
    ui.setStatus('Save projection unavailable');
    ui.add(alertBox(doc, 'save-game-read-error', { code: 'READ_MODEL_UNAVAILABLE', reason: null, message: 'Save projection unavailable' }, 'Save status unavailable'));
    return;
  }
  const durable = projection.durable;
  const durableSection = section(doc, 'Durable save status (local autosave)', {
    id: 'save-durable-status',
    'data-label': durable.displayLabel,
    'data-claims-saved': String(durable.claimsSaved),
    'data-unsaved-ticks': durable.unsavedTicks === null ? '' : String(durable.unsavedTicks),
    'data-last-saved-tick': durable.lastSavedTick === null ? '' : String(durable.lastSavedTick),
    'data-error-code': durable.lastError?.code ?? '',
    'data-reported-label': durable.reportedLabel ?? '',
  });
  durableSection.appendChild(line(
    doc,
    durable.available
      ? `Status: ${durable.displayLabel} · tick ${durable.tick ?? 'n/a'} · last saved tick ${durable.lastSavedTick ?? 'none'} · unsaved ticks ${durable.unsavedTicks ?? 'n/a'} · commit age ticks ${durable.commitAgeTicks ?? 'n/a'} · next due tick ${durable.nextDueTick ?? 'n/a'}`
      : `Status: STATUS_UNAVAILABLE — ${durable.note}`,
  ));
  durableSection.appendChild(line(doc, durable.note, { attrs: { 'data-persistence-hint': 'durable-save-truth' } }));
  if (durable.lastError) {
    durableSection.appendChild(alertBox(doc, 'save-durable-error', {
      code: durable.lastError.code,
      reason: null,
      message: `${durable.lastError.message}${durable.lastError.tick !== null ? ` (tick ${durable.lastError.tick}, generation ${durable.lastError.generation ?? 'n/a'})` : ''}`,
      stage: 'AUTOSAVE',
      tick: durable.lastError.tick,
    }, 'Last save failed'));
  }
  ui.add(durableSection);

  const jobSection = section(doc, 'Save game to file (.sdasave export)', { id: 'save-game-job-section' });
  jobSection.appendChild(line(doc, 'Saving game to file exports a complete .sdasave. It is separate from profile export and never writes the live database.'));
  const exportJob = projection.exportJob;
  const controls = createNode(doc, 'div', { className: 'persistence-controls' });
  const startButton = ui.intentButton(
    PERSISTENCE_PANEL_LABELS.SAVE_GAME_ACTION,
    'startExport',
    {},
    {
      id: 'save-game-start',
      className: 'settings-button persistence-primary',
      disabled: exportJob.running,
      attributes: { 'data-save-game-action': 'start', 'data-running': String(exportJob.running) },
    },
  );
  controls.appendChild(startButton);
  if (exportJob.running) {
    const cancelButton = ui.intentButton(
      PERSISTENCE_PANEL_LABELS.CANCEL_EXPORT,
      'cancelExport',
      {},
      {
        id: 'save-game-cancel',
        className: 'settings-button persistence-cancel',
        attributes: { 'data-save-game-action': 'cancel', 'data-cancel-requested': String(exportJob.cancelRequested) },
      },
    );
    controls.appendChild(cancelButton);
  }
  jobSection.appendChild(controls);
  const progress = createNode(doc, 'div', {
    id: 'save-game-progress',
    className: 'persistence-progress',
    attrs: {
      'data-status': exportJob.status,
      'data-step': exportJob.step ?? '',
      'data-fraction': exportJob.fraction === null ? '' : String(exportJob.fraction),
      'data-indeterminate': String(exportJob.indeterminate),
      'data-steps': exportJob.steps.join(','),
      'data-cancel-requested': String(exportJob.cancelRequested),
    },
  });
  progress.appendChild(line(doc, exportJob.wording));
  progress.appendChild(line(doc, `Steps: ${exportJob.steps.join(' → ')} · step ${exportJob.step ?? 'STARTING'} · fraction ${exportJob.fraction ?? 0}${exportJob.indeterminate ? ' (indeterminate until first phase reports)' : ''} · claimsBrowserWrite: false`));
  jobSection.appendChild(progress);
  const exportResult = projection.exportResult;
  if (exportResult) {
    const resultBox = createNode(doc, 'div', {
      id: 'save-game-result',
      className: 'persistence-result',
      attrs: {
        role: 'status',
        'aria-live': 'polite',
        'data-status': exportResult.status ?? '',
        'data-file-ready': String(exportResult.fileReadyForDownload),
        'data-claims-browser-write': String(exportResult.claimsBrowserWrite),
        'data-checksum': exportResult.checksum ?? '',
        'data-filename': exportResult.filename ?? '',
      },
    });
    resultBox.appendChild(line(doc, `File ready for download — ${exportResult.filename ?? 'savefile'} · ${formatBytes(exportResult.bytes)} · checksum ${exportResult.checksum ?? 'n/a'}. ${PERSISTENCE_DOWNLOAD_DISCLAIMER}`));
    resultBox.appendChild(line(doc, `Summary: sessions ${exportResult.summary?.sessions?.join(', ') || 'n/a'} · tick ${exportResult.summary?.tick ?? 'n/a'} · launch ${exportResult.launch?.launch ?? 'PAUSED_AUTO'} · writes ${exportResult.writes} · claimsBrowserWrite: ${exportResult.claimsBrowserWrite}`));
    const canDownload = typeof Blob === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
    const downloadButton = ui.button('Download .sdasave', {
      id: 'save-game-download',
      className: 'settings-button persistence-download',
      disabled: !canDownload || service.getExportText() === null,
      attributes: { 'data-save-game-action': 'download', 'data-claims-browser-write': 'false' },
      onClick: () => {
        const text = service.getExportText();
        if (text === null) {
          if (panelRef() && panelRef().isOpen) panelRef().setStatus('DOWNLOAD_UNAVAILABLE — no export document is available.');
          return;
        }
        const outcome = downloadText(doc, exportResult.filename || 'savefile.sdasave', text, 'application/json');
        const recorded = service.recordDownload(outcome);
        if (panelRef() && panelRef().isOpen) {
          panelRef().setStatus(recorded.ok
            ? `DOWNLOAD_REQUESTED — ${exportResult.filename ?? 'savefile'} prepared for download. ${PERSISTENCE_DOWNLOAD_DISCLAIMER}`
            : `DOWNLOAD_UNAVAILABLE — ${outcome.message}`);
        }
      },
    });
    resultBox.appendChild(downloadButton);
    jobSection.appendChild(resultBox);
  }
  if (projection.exportError) {
    jobSection.appendChild(alertBox(doc, 'save-game-error', projection.exportError, 'Export failed'));
  }
  ui.add(jobSection);
  ui.setStatus(exportJob.running ? exportJob.wording : (projection.exportError ? `Export failed: ${formatFailure(projection.exportError)}` : (exportResult ? 'File ready for download — browser disk write is not claimed.' : 'Save game to file ready.')));
}

/* ---- Load game panel ---------------------------------------------------- */

function renderLoadGamePanel(projection, ui, wrapper, panelRef, service) {
  const doc = ui.doc;
  wrapper._helpers.cleanupListeners();
  ui.clear();
  if (!projection || projection.ok !== true) {
    ui.setStatus('Load projection unavailable');
    ui.add(alertBox(doc, 'load-game-read-error', { code: 'READ_MODEL_UNAVAILABLE', reason: null, message: 'Load projection unavailable' }, 'Load status unavailable'));
    return;
  }
  const inputSection = section(doc, 'Load game from file (.sdasave)', { id: 'load-game-input-section' });
  inputSection.appendChild(line(doc, PERSISTENCE_REPLACE_NOTE, { attrs: { 'data-persistence-note': 'replace-not-xp-penalty' } }));
  const fileLabel = createNode(doc, 'label', {
    className: 'persistence-label',
    text: 'Choose a .sdasave file',
    attrs: { for: 'load-game-file' },
  });
  const fileInput = createNode(doc, 'input', {
    id: 'load-game-file',
    className: 'persistence-file',
    attrs: { type: 'file', accept: '.sdasave,.json,application/json', 'aria-label': 'Choose a .sdasave file' },
  });
  wrapper._helpers.addLocalListener(fileInput, 'change', (event) => {
    const file = event && event.target && event.target.files ? event.target.files[0] : null;
    if (!file || typeof file.text !== 'function') return;
    Promise.resolve(file.text()).then((text) => {
      wrapper._loadText = String(text);
      wrapper._loadArmed = false;
      const area = doc.getElementById('load-game-text');
      if (area) area.value = wrapper._loadText;
      service.setDraftText(wrapper._loadText);
    }).catch(() => {
      if (panelRef() && panelRef().isOpen) panelRef().setStatus('PREVIEW_FAILED — could not read the selected file.');
    });
  });
  const textArea = createNode(doc, 'textarea', {
    id: 'load-game-text',
    className: 'persistence-textarea',
    value: wrapper._loadText,
    attrs: { rows: '5', 'aria-label': 'Paste .sdasave JSON text', placeholder: 'Paste .sdasave contents here or choose a file above' },
  });
  wrapper._helpers.addLocalListener(textArea, 'input', () => {
    wrapper._loadText = String(textArea.value ?? '');
    wrapper._loadArmed = false;
    service.setDraftText(wrapper._loadText);
  });
  const previewButton = ui.intentButton(
    PERSISTENCE_PANEL_LABELS.PREVIEW_FILE,
    'preview',
    { getText: () => wrapper._loadText },
    {
      id: 'load-game-preview-button',
      className: 'settings-button persistence-primary',
      disabled: projection.importJob.running,
    },
  );
  append(inputSection, fileLabel, fileInput, textArea, previewButton);
  ui.add(inputSection);

  if (projection.previewError) {
    ui.add(alertBox(doc, 'load-game-preview-error', projection.previewError, 'Preview failed'));
  }
  const preview = projection.preview;
  let previewMatchesDraft = false;
  if (preview) {
    previewMatchesDraft = wrapper._loadText === wrapper._previewText;
    const previewSection = createNode(doc, 'div', {
      id: 'load-game-preview',
      className: 'persistence-preview',
      attrs: {
        'data-preview-id': preview.previewId,
        'data-checksum': preview.checksum ?? '',
        'data-tick': preview.tick ?? '',
        'data-sessions': preview.sessions.join(','),
        'data-writes': String(preview.writes),
      },
    });
    previewSection.appendChild(createNode(doc, 'h4', { className: 'persistence-subtitle', text: 'Validated preview summary' }));
    previewSection.appendChild(line(doc, `Preview id: ${preview.previewId}`, { attrs: { 'data-field': 'previewId' } }));
    previewSection.appendChild(line(doc, `Checksum: ${preview.checksum} · active session ${preview.activeSessionKind} · createdAt ${preview.createdAt ?? 'n/a'} · writes ${preview.writes}`));
    previewSection.appendChild(line(doc, `Sessions: ${preview.sessions.join(', ') || 'none'} (${preview.sessionCount}) · ids ACADEMY=${preview.sessionIds.ACADEMY ?? 'none'} / CHAOS=${preview.sessionIds.CHAOS ?? 'none'} · active tick ${preview.tick ?? 'n/a'} · ACADEMY tick ${preview.ticks.ACADEMY ?? 'n/a'} · CHAOS tick ${preview.ticks.CHAOS ?? 'n/a'}`));
    previewSection.appendChild(line(doc, `XP/level: ${preview.xp.text}`));
    previewSection.appendChild(line(doc, `Daily: ${preview.daily.text}`));
    previewSection.appendChild(line(doc, `Company: ${preview.company.present ? `${preview.company.months} months, ${preview.company.entries} entries, ${preview.company.investments} investments` : 'absent'} · KPI: ${preview.kpi.present ? `${preview.kpi.dayBuckets} day / ${preview.kpi.monthBuckets} month buckets` : 'absent'}`));
    previewSection.appendChild(line(doc, `Profile: ${preview.profile ? `${preview.profile.profileId} · active ${preview.profile.activeVersionId} · base ${preview.profile.baseVersionId ?? 'n/a'} · ${preview.profile.versionCount} version(s) · engine ${preview.profile.engineVersion ?? 'n/a'}` : 'absent'}`));
    previewSection.appendChild(line(doc, `Scenarios: active ${preview.scenarios.activeCount} · total ${preview.scenarios.total} · Decor: ${preview.decor.present ? `${preview.decor.sessionId} epoch ${preview.decor.worldEpoch} checksum ${preview.decor.checksum}` : 'absent'} · Replays: ${preview.replays.count} (${formatBytes(preview.replays.totalDecodedBytes)})`));
    previewSection.appendChild(line(doc, `Sizes: ${preview.sizes.text} · launch plan ${preview.launch.text}`));
    previewSection.appendChild(line(doc, `Would replace current state: ${preview.replaces.currentState ? `tick ${preview.replaces.currentState.tick ?? 'n/a'} · XP ${formatMicroXp(preview.replaces.currentState.xpBalanceMicroXp)} · level ${preview.replaces.currentState.level ?? 'n/a'} · daily rewards ${preview.replaces.currentState.dailyRewardCount ?? 'n/a'} · settlements ${preview.replaces.currentState.settlementCount ?? 'n/a'} · economic revision ${preview.replaces.currentState.economicRevision ?? 'n/a'}` : 'current state unavailable'} · xpPenalty=${preview.replaces.xpPenalty}`));
    previewSection.appendChild(line(doc, PERSISTENCE_REPLACE_NOTE, { attrs: { 'data-persistence-note': 'replacement-confirmation' } }));
    const confirmId = `load-confirm-${safeIdPart(preview.previewId.slice(0, 12))}`;
    const confirmText = `Confirm replacement of current progress with the previewed savefile ${preview.previewId}? Loading replaces current progress and both sessions. This is a replacement, not an XP penalty.`;
    const armButton = createNode(doc, 'button', {
      id: 'load-game-arm',
      className: 'settings-button persistence-arm',
      text: PERSISTENCE_PANEL_LABELS.ARM_REPLACE,
      attrs: {
        type: 'button',
        'data-load-action': 'arm',
        'data-preview-id': preview.previewId,
        'data-confirm-id': confirmId,
      },
    });
    const confirmGroup = createNode(doc, 'div', {
      id: 'load-game-confirm-group',
      className: 'persistence-confirm',
      attrs: { role: 'group', 'aria-label': 'Confirm savefile replacement', 'data-preview-id': preview.previewId },
    });
    confirmGroup.hidden = true;
    confirmGroup.appendChild(createNode(doc, 'p', { className: 'persistence-warning', text: confirmText }));
    const confirmButton = ui.intentButton(
      PERSISTENCE_PANEL_LABELS.CONFIRM_REPLACE,
      'confirmImport',
      { getText: () => wrapper._loadText, previewId: preview.previewId },
      {
        id: 'load-game-confirm',
        className: 'settings-button persistence-confirm-button',
        attributes: { 'data-load-action': 'confirm', 'data-preview-id': preview.previewId },
      },
    );
    const cancelConfirm = ui.button(PERSISTENCE_PANEL_LABELS.CANCEL, {
      id: 'load-game-cancel-confirm',
      className: 'settings-button persistence-cancel',
      attributes: { 'data-load-action': 'cancel-confirm' },
      onClick: () => {
        wrapper._loadArmed = false;
        confirmGroup.hidden = true;
        armButton.hidden = false;
        safeFocus(armButton);
        if (panelRef() && panelRef().isOpen) panelRef().setStatus('Cancelled — replacement not confirmed.');
      },
    });
    append(confirmGroup, confirmButton, cancelConfirm);
    armButton.disabled = !previewMatchesDraft || projection.importJob.running;
    armButton.setAttribute('aria-disabled', String(armButton.disabled));
    if (armButton.disabled) {
      armButton.setAttribute('data-disabled-reason', !previewMatchesDraft ? 'PREVIEW_STALE_INPUT_CHANGED' : 'IMPORT_RUNNING');
      armButton.setAttribute('aria-describedby', 'load-game-preview-mismatch');
    }
    if (wrapper._loadArmed && previewMatchesDraft && !projection.importJob.running) {
      armButton.hidden = true;
      confirmGroup.hidden = false;
    }
    if (typeof armButton.addEventListener === 'function') {
      wrapper._helpers.addLocalListener(armButton, 'click', () => {
        if (armButton.disabled) return;
        wrapper._loadArmed = true;
        armButton.hidden = true;
        confirmGroup.hidden = false;
        if (panelRef() && panelRef().isOpen) panelRef().setStatus(`Confirmation required — ${confirmText}`);
        safeFocus(confirmButton);
      });
    }
    previewSection.appendChild(armButton);
    previewSection.appendChild(confirmGroup);
    if (!previewMatchesDraft) {
      previewSection.appendChild(createNode(doc, 'p', {
        id: 'load-game-preview-mismatch',
        className: 'persistence-warning',
        text: 'Input changed after preview — preview again before confirming (PREVIEW_STALE).',
      }));
    }
    ui.add(previewSection);
  }

  if (projection.importJob.running) {
    const jobSection = section(doc, 'Import progress', { id: 'load-game-job-progress', 'data-status': projection.importJob.status, 'data-step': projection.importJob.step ?? '', 'data-fraction': projection.importJob.fraction === null ? '' : String(projection.importJob.fraction), 'data-indeterminate': String(projection.importJob.indeterminate) });
    jobSection.appendChild(line(doc, projection.importJob.wording));
    jobSection.appendChild(line(doc, `Steps: ${projection.importJob.steps.join(' → ')} · step ${projection.importJob.step ?? 'STARTING'} · fraction ${projection.importJob.fraction ?? 0}`));
    jobSection.appendChild(ui.intentButton(PERSISTENCE_PANEL_LABELS.CANCEL_IMPORT, 'cancelImport', {}, {
      id: 'load-game-cancel',
      className: 'settings-button persistence-cancel',
      attributes: { 'data-load-action': 'cancel-import', 'data-cancel-requested': String(projection.importJob.cancelRequested) },
    }));
    ui.add(jobSection);
  }

  if (projection.importResult) {
    const result = projection.importResult;
    const box = createNode(doc, 'div', {
      id: 'load-game-result',
      className: 'persistence-result',
      attrs: {
        role: 'status',
        'aria-live': 'polite',
        'data-ok': 'true',
        'data-status': result.status ?? '',
        'data-committed': String(result.committed),
        'data-durable': String(result.durable),
        'data-published': String(result.published),
        'data-xp-delta': result.xpDelta ?? '',
        'data-daily-count': result.dailyRewardCount ?? '',
        'data-daily-unchanged': String(result.dailyRewardCountUnchanged),
        'data-economic-revision': result.economicRevision ?? '',
        'data-launch': result.launch.launch ?? '',
        'data-reload-scheduled': String(result.reloadScheduled),
      },
    });
    box.appendChild(createNode(doc, 'h4', { className: 'persistence-subtitle', text: 'Import outcome' }));
    box.appendChild(line(doc, result.text));
    box.appendChild(line(doc, `XP: ${formatMicroXp(result.xpBalanceMicroXp)} · level ${result.level ?? 'n/a'} · xpDelta ${result.xpDelta ?? 0} · previous ${formatMicroXp(result.previousXpBalanceMicroXp)}`));
    box.appendChild(line(doc, `Daily: ${result.dailyRewardCount ?? 0} reward(s)${result.dailyRewardCountUnchanged ? ' (unchanged)' : ''} · date ${result.dailyDate ?? 'n/a'} · settlements ${result.settlementCount} · economicRevision ${result.economicRevision ?? 'n/a'}${result.economicRevisionUnchanged ? ' (unchanged)' : ''}`));
    box.appendChild(line(doc, `Launch plan: ${result.launch.text} · rewardsReapplied ${result.rewardsReapplied} · offlineTicksCredited ${result.offlineTicksCredited} · recovered segments ${result.launch.recoveredSegments} · jobs relaunch ${result.launch.jobsRelaunch} / invalidated ${result.launch.jobsInvalidated} · reloadScheduled=${result.reloadScheduled}`));
    box.appendChild(line(doc, `Replacement: replacesCurrentProgress=${result.replacesCurrentProgress} · xpPenalty=${result.xpPenalty} · writes ${result.writes} · claimsBrowserWrite: false`));
    ui.add(box);
  }
  if (projection.importError) {
    ui.add(alertBox(doc, 'load-game-error', projection.importError, 'Load failed'));
  }
  if (projection.importError) ui.setStatus(`Load failed: ${formatFailure(projection.importError)}`);
  else if (projection.importResult) ui.setStatus(projection.importResult.text);
  else if (projection.importJob.running) ui.setStatus(projection.importJob.wording);
  else if (projection.preview) ui.setStatus(`Preview ready (${projection.preview.previewId}) — confirmation required before replacing current progress.`);
  else ui.setStatus('Load game from file ready.');
}

/* ---- Profile export panel ----------------------------------------------- */

function renderProfileExportPanel(projection, ui, wrapper, panelRef, service) {
  const doc = ui.doc;
  wrapper._helpers.cleanupListeners();
  ui.clear();
  if (!projection || projection.ok !== true) {
    ui.setStatus('Profile export projection unavailable');
    ui.add(alertBox(doc, 'profile-export-read-error', { code: 'READ_MODEL_UNAVAILABLE', reason: null, message: 'Profile export projection unavailable' }, 'Profile export unavailable'));
    return;
  }
  const sectionNode = section(doc, 'Export profile (profile document, not a game save)', { id: 'profile-export-section' });
  sectionNode.appendChild(line(doc, PERSISTENCE_PROFILE_DISTINCT_NOTE, { attrs: { id: 'profile-export-distinct', 'data-persistence-note': 'profile-export-not-savefile' } }));
  sectionNode.appendChild(line(doc, `Profile: ${projection.profileId ?? 'unavailable'} · engine ${projection.engineVersion ?? 'n/a'} · default export includes aggregates and reference-only telemetry (raw telemetry not requested; cap 512 only via explicit pure opt-in).`));
  if (!projection.storeAvailable) {
    sectionNode.appendChild(alertBox(doc, 'profile-export-store-error', { code: 'PROFILE_STORE_UNAVAILABLE', reason: 'PROFILE_STORE_UNAVAILABLE', message: 'Profile store/transfer ports are unavailable.' }, 'Profile export unavailable'));
  }
  const running = projection.exportJob.running;
  const button = ui.intentButton(PERSISTENCE_PANEL_LABELS.PROFILE_EXPORT_ACTION, 'exportProfile', {}, {
    id: 'profile-export-start',
    className: 'settings-button persistence-primary',
    disabled: running || !projection.storeAvailable,
    attributes: { 'data-profile-export-action': 'start', 'data-running': String(running) },
  });
  sectionNode.appendChild(button);
  const progress = createNode(doc, 'div', {
    id: 'profile-export-progress',
    className: 'persistence-progress',
    attrs: {
      'data-status': projection.exportJob.status,
      'data-step': running ? 'EXPORT_PROFILE' : (projection.exportResult ? 'READY' : ''),
      'data-fraction': running ? '' : (projection.exportResult ? '1' : ''),
      'data-indeterminate': String(running),
    },
  });
  progress.appendChild(line(doc, running ? 'Exporting profile — indeterminate (single validation/assembly phase, no cooperative cancel step in profile-transfer).' : `Profile export job: ${projection.exportJob.status} · step ${running ? 'EXPORT_PROFILE' : (projection.exportResult ? 'READY' : 'IDLE')} · fraction ${projection.exportResult ? 1 : 0}`));
  sectionNode.appendChild(progress);
  const result = projection.exportResult;
  if (result) {
    const box = createNode(doc, 'div', {
      id: 'profile-export-result',
      className: 'persistence-result',
      attrs: {
        role: 'status',
        'aria-live': 'polite',
        'data-status': result.status,
        'data-profile-id': result.profileId ?? '',
        'data-checksum': result.checksum ?? '',
        'data-versions': result.counts.versions,
        'data-telemetry-included': String(result.telemetry.included),
        'data-raw-event-count': result.telemetry.rawEventCount,
        'data-raw-telemetry-included': String(result.rawTelemetryIncluded),
        'data-distinct-from-savefile': 'true',
      },
    });
    box.appendChild(line(doc, `Profile export ready — ${result.profileId ?? 'unknown'} · active ${result.activeVersionId ?? 'n/a'} · checksum ${result.checksum ?? 'n/a'}. This is a profile export, not a game save.`));
    box.appendChild(line(doc, `Counts: versions ${result.counts.versions} (base ${result.counts.baseVersions ?? 'n/a'}, derived ${result.counts.derivedVersions ?? 'n/a'}, manual ${result.counts.manualTuningVersions ?? 'n/a'}, learning ${result.counts.learningVersions ?? 'n/a'}) · parameters ${result.counts.parameters ?? 'n/a'} · reserved ${result.counts.reservedParameters ?? 'n/a'} · sources segments ${result.counts.sourceSegments ?? 'n/a'} / interventions ${result.counts.sourceInterventions ?? 'n/a'}`));
    box.appendChild(line(doc, `Aggregates: indicators ${result.aggregates.indicatorsCount} · evidence rows ${result.aggregates.evidenceCount} · telemetry included=${result.telemetry.included} rawEventCount=${result.telemetry.rawEventCount} segmentIds=${result.telemetry.segmentIdsCount} events=${result.telemetry.eventsCount} (reference-only=${result.telemetry.referenceOnly})`));
    for (const version of result.versions) {
      box.appendChild(line(doc, `Version ${version.versionId} · parent ${version.parentVersionId ?? 'none'} · depth ${version.depth} · ${version.sourceCategory} · checksum ${version.checksum}`));
    }
    const canDownload = typeof Blob === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
    const downloadButton = ui.button('Download profile (.json)', {
      id: 'profile-export-download',
      className: 'settings-button persistence-download',
      disabled: !canDownload || service.getExportText() === null,
      attributes: { 'data-profile-export-action': 'download' },
      onClick: () => {
        const text = service.getExportText();
        if (text === null) {
          if (panelRef() && panelRef().isOpen) panelRef().setStatus('DOWNLOAD_UNAVAILABLE — no profile export document is available.');
          return;
        }
        const outcome = downloadText(doc, result.filename || 'profile-export.json', text, 'application/json');
        if (panelRef() && panelRef().isOpen) {
          panelRef().setStatus(outcome.ok
            ? `DOWNLOAD_REQUESTED — profile export ${result.filename ?? 'profile.json'} prepared. ${PERSISTENCE_DOWNLOAD_DISCLAIMER}`
            : `DOWNLOAD_UNAVAILABLE — ${outcome.message}`);
        }
      },
    });
    box.appendChild(downloadButton);
    sectionNode.appendChild(box);
  }
  if (projection.exportError) {
    sectionNode.appendChild(alertBox(doc, 'profile-export-error', projection.exportError, 'Profile export failed'));
  }
  ui.add(sectionNode);
  if (projection.exportError) ui.setStatus(`Profile export failed: ${formatFailure(projection.exportError)}`);
  else if (result) ui.setStatus(`Profile export ready — ${result.checksum ?? ''}`);
  else if (running) ui.setStatus('Exporting profile…');
  else ui.setStatus('Profile export ready — separate from saving the game.');
}

/* ---- Profile import panel ----------------------------------------------- */

function renderProfileImportPanel(projection, ui, wrapper, panelRef, service) {
  const doc = ui.doc;
  wrapper._helpers.cleanupListeners();
  ui.clear();
  if (!projection || projection.ok !== true) {
    ui.setStatus('Profile import projection unavailable');
    ui.add(alertBox(doc, 'profile-import-read-error', { code: 'READ_MODEL_UNAVAILABLE', reason: null, message: 'Profile import projection unavailable' }, 'Profile import unavailable'));
    return;
  }
  const inputSection = section(doc, 'Import profile (versions only, never auto-activated)', { id: 'profile-import-input-section' });
  inputSection.appendChild(line(doc, PERSISTENCE_PROFILE_IMPORT_NOTE, { attrs: { id: 'profile-import-distinct', 'data-persistence-note': 'profile-import-no-auto-activation' } }));
  inputSection.appendChild(line(doc, `Target profile id: ${projection.profileId ?? 'unavailable'} · engine ${projection.engineVersion ?? 'n/a'} · store ${projection.storeAvailable ? 'available' : 'unavailable'}`));
  if (!projection.storeAvailable) {
    inputSection.appendChild(alertBox(doc, 'profile-import-store-error', { code: 'PROFILE_STORE_UNAVAILABLE', reason: 'PROFILE_STORE_UNAVAILABLE', message: 'Profile store/transfer ports are unavailable.' }, 'Profile import unavailable'));
  }
  inputSection.appendChild(createNode(doc, 'label', {
    className: 'persistence-label',
    text: 'Choose a profile export (.json) file',
    attrs: { for: 'profile-import-file' },
  }));
  const fileInput = createNode(doc, 'input', {
    id: 'profile-import-file',
    className: 'persistence-file',
    attrs: { type: 'file', accept: '.json,application/json', 'aria-label': 'Choose a profile export file' },
  });
  wrapper._helpers.addLocalListener(fileInput, 'change', (event) => {
    const file = event && event.target && event.target.files ? event.target.files[0] : null;
    if (!file || typeof file.text !== 'function') return;
    Promise.resolve(file.text()).then((text) => {
      wrapper._profileText = String(text);
      wrapper._profileArmed = false;
      const area = doc.getElementById('profile-import-text');
      if (area) area.value = wrapper._profileText;
      service.setDraftText(wrapper._profileText);
    }).catch(() => {
      if (panelRef() && panelRef().isOpen) panelRef().setStatus('PREVIEW_FAILED — could not read the selected profile file.');
    });
  });
  const textArea = createNode(doc, 'textarea', {
    id: 'profile-import-text',
    className: 'persistence-textarea',
    value: wrapper._profileText,
    attrs: { rows: '5', 'aria-label': 'Paste profile export JSON text', placeholder: 'Paste profile export JSON here or choose a file above' },
  });
  wrapper._helpers.addLocalListener(textArea, 'input', () => {
    wrapper._profileText = String(textArea.value ?? '');
    wrapper._profileArmed = false;
    wrapper._paramActivationArmed = null;
    service.setDraftText(wrapper._profileText);
  });
  append(
    inputSection,
    fileInput,
    textArea,
    ui.intentButton(PERSISTENCE_PANEL_LABELS.PREVIEW_PROFILE, 'previewImport', { getText: () => wrapper._profileText }, {
      id: 'profile-import-preview-button',
      className: 'settings-button persistence-primary',
      disabled: projection.importJob.running || !projection.storeAvailable,
    }),
  );
  ui.add(inputSection);

  if (projection.importPreviewError) {
    ui.add(alertBox(doc, 'profile-import-preview-error', projection.importPreviewError, 'Profile preview failed'));
  }
  const preview = projection.importPreview;
  const previewMatchesDraft = preview !== null && wrapper._profileText === wrapper._previewText;
  if (preview) {
    const box = createNode(doc, 'div', {
      id: 'profile-import-preview',
      className: 'persistence-preview',
      attrs: {
        'data-profile-id': preview.profileId ?? '',
        'data-checksum': preview.checksum ?? '',
        'data-active-version': preview.activeVersionId ?? '',
        'data-versions': preview.counts.versions,
        'data-raw-telemetry': String(preview.telemetry.included),
        'data-reserved-null': String(preview.reservedKeys.allNull),
      },
    });
    box.appendChild(createNode(doc, 'h4', { className: 'persistence-subtitle', text: 'Validated profile preview' }));
    box.appendChild(line(doc, `Profile ${preview.profileId} · sourceCategory ${preview.sourceCategory ?? 'n/a'} · informational activeVersionId ${preview.activeVersionId ?? 'n/a'} · engine ${preview.engineVersion ?? 'n/a'} · checksum ${preview.checksum ?? 'n/a'}`));
    box.appendChild(line(doc, `Format ${preview.format} v${preview.formatVersion} / schema ${preview.schemaVersion} / units ${preview.units} · createdAt ${preview.createdAt ?? 'n/a'} · player ${preview.playerId ?? 'none'}`));
    box.appendChild(line(doc, `Counts: versions ${preview.counts.versions} (base ${preview.counts.baseVersions ?? 'n/a'}, derived ${preview.counts.derivedVersions ?? 'n/a'}, manual ${preview.counts.manualTuningVersions ?? 'n/a'}, learning ${preview.counts.learningVersions ?? 'n/a'}) · parameters ${preview.counts.parameters ?? 'n/a'} · reserved ${preview.counts.reservedParameters ?? 'n/a'} · source segments ${preview.counts.sourceSegments ?? 'n/a'} / interventions ${preview.counts.sourceInterventions ?? 'n/a'}`));
    box.appendChild(line(doc, `Aggregates: indicators ${preview.aggregates.indicatorsCount} · evidence rows ${preview.aggregates.evidenceCount} · telemetry included=${preview.telemetry.included} rawEventCount=${preview.telemetry.rawEventCount} segmentIds=${preview.telemetry.segmentIdsCount} events=${preview.telemetry.eventsCount} (reference-only=${preview.telemetry.referenceOnly})`));
    box.appendChild(line(doc, `Reserved keys: ${preview.reservedKeys.count} (all null=${preview.reservedKeys.allNull}${preview.reservedKeys.nonNullCount > 0 ? `, non-null ${preview.reservedKeys.nonNullCount}` : ''})`));
    for (const version of preview.versions) {
      box.appendChild(line(doc, `Version ${version.versionId} · parent ${version.parentVersionId ?? 'none'} · depth ${version.depth} · ${version.sourceCategory} · checksum ${version.checksum} · changes ${version.changesCount}`));
    }
    box.appendChild(line(doc, PERSISTENCE_PROFILE_IMPORT_NOTE, { attrs: { 'data-persistence-note': 'profile-preview-import-note' } }));
    const armButton = createNode(doc, 'button', {
      id: 'profile-import-arm',
      className: 'settings-button persistence-arm',
      text: PERSISTENCE_PANEL_LABELS.ARM_PROFILE_IMPORT,
      attrs: {
        type: 'button',
        'data-profile-import-action': 'arm',
        'data-checksum': preview.checksum ?? '',
      },
    });
    const confirmGroup = createNode(doc, 'div', {
      id: 'profile-import-confirm-group',
      className: 'persistence-confirm',
      attrs: { role: 'group', 'aria-label': 'Confirm profile import (does not activate)', 'data-checksum': preview.checksum ?? '' },
    });
    confirmGroup.hidden = true;
    confirmGroup.appendChild(createNode(doc, 'p', {
      className: 'persistence-warning',
      text: `Confirm import of profile versions for ${preview.profileId}? Import writes immutable versions only. It does NOT activate the profile and does NOT change progress, settings, economy or XP.`,
    }));
    const confirmButton = ui.intentButton(
      PERSISTENCE_PANEL_LABELS.CONFIRM_IMPORT_PROFILE,
      'confirmImportProfile',
      { getText: () => wrapper._profileText },
      {
        id: 'profile-import-confirm',
        className: 'settings-button persistence-confirm-button',
        attributes: { 'data-profile-import-action': 'confirm', 'data-checksum': preview.checksum ?? '' },
      },
    );
    const cancelButton = ui.button(PERSISTENCE_PANEL_LABELS.CANCEL, {
      id: 'profile-import-cancel',
      className: 'settings-button persistence-cancel',
      attributes: { 'data-profile-import-action': 'cancel-confirm' },
      onClick: () => {
        wrapper._profileArmed = false;
        confirmGroup.hidden = true;
        armButton.hidden = false;
        safeFocus(armButton);
        if (panelRef() && panelRef().isOpen) panelRef().setStatus('Cancelled — profile import not confirmed.');
      },
    });
    append(confirmGroup, confirmButton, cancelButton);
    armButton.disabled = !previewMatchesDraft || projection.importJob.running;
    armButton.setAttribute('aria-disabled', String(armButton.disabled));
    if (wrapper._profileArmed && previewMatchesDraft && !projection.importJob.running) {
      armButton.hidden = true;
      confirmGroup.hidden = false;
    }
    wrapper._helpers.addLocalListener(armButton, 'click', () => {
      if (armButton.disabled) return;
      wrapper._profileArmed = true;
      armButton.hidden = true;
      confirmGroup.hidden = false;
      if (panelRef() && panelRef().isOpen) panelRef().setStatus(`Confirmation required — import profile versions for ${preview.profileId}. Import does not activate and does not change progress, settings or economy.`);
      safeFocus(confirmButton);
    });
    box.appendChild(armButton);
    box.appendChild(confirmGroup);
    if (!previewMatchesDraft) {
      box.appendChild(createNode(doc, 'p', {
        className: 'persistence-warning',
        text: 'Profile text changed after preview — preview again before confirming (PREVIEW_STALE).',
      }));
    }
    ui.add(box);
  }

  if (projection.importError) {
    ui.add(alertBox(doc, 'profile-import-error', projection.importError, 'Profile import failed'));
  }
  const importResult = projection.importResult;
  if (importResult) {
    const ok = importResult.ok === true;
    const box = createNode(doc, 'div', {
      id: 'profile-import-result',
      className: ok ? 'persistence-result' : 'persistence-error',
      attrs: {
        role: ok ? 'status' : 'alert',
        'aria-live': ok ? 'polite' : 'assertive',
        'data-ok': String(ok),
        'data-status': importResult.status ?? '',
        'data-code': importResult.code ?? '',
        'data-profile-id': importResult.profileId ?? '',
        'data-activated': String(importResult.activated),
        'data-activation': importResult.activationNull ? 'null' : 'present',
        'data-persisted': String(importResult.persisted),
      },
    });
    box.appendChild(createNode(doc, 'h4', { className: 'persistence-subtitle', text: 'Profile import outcome' }));
    box.appendChild(line(doc, importResult.text));
    if (ok) {
      box.appendChild(line(doc, `Imported ids: ${importResult.importedIds.join(', ') || 'none'} · deduplicated ids: ${importResult.deduplicatedIds.join(', ') || 'none'} · documentActiveVersionId (informational) ${importResult.documentActiveVersionId ?? 'null'}`));
      box.appendChild(line(doc, `activated=${importResult.activated} (${importResult.activated ? 'true' : 'false'}) · activation=${importResult.activationNull ? 'null' : 'present'} · no automatic activation occurred; progress/settings/economy untouched.`, { attrs: { 'data-persistence-note': 'no-auto-activation' } }));
    }
    ui.add(box);
  }

  /* ---- Explicit activation section ---- */
  const activationSection = section(doc, 'Explicit profile activation (separate confirmed step)', { id: 'profile-activation-section' });
  activationSection.appendChild(line(doc, 'Activation rotates the learning epoch, closes the open segment with PROFILE_CHANGE, invalidates old-epoch learning jobs and publishes one common fleet activation for all taxis/civilians. Vehicles are not teleported; XP, progress, settings and economy are untouched. The durable activation pointer and epoch are written only after the barrier commits.'));
  if (projection.activation.pending) {
    const pending = projection.activation.pending;
    const pendingBox = createNode(doc, 'div', {
      id: 'profile-activation-pending',
      className: 'persistence-result',
      attrs: {
        role: 'status',
        'aria-live': 'polite',
        'data-status': 'PENDING',
        'data-code': pending.code ?? 'TICK_NOT_REACHED',
        'data-profile-id': pending.profileId ?? '',
        'data-version-id': pending.versionId ?? '',
        'data-resolve-at-tick': pending.resolveAtTick,
        'data-current-tick': projection.tick,
      },
    });
    pendingBox.appendChild(line(doc, `PENDING [${pending.code ?? 'TICK_NOT_REACHED'}] — ${pending.profileId}/${pending.versionId} waits for tick boundary ${pending.resolveAtTick} (current tick ${projection.tick}). activated=false; persisted=false; no durable activation written yet.`));
    const resolveButton = ui.intentButton(
      `Resolve activation at tick ${pending.resolveAtTick}`,
      'resolveActivation',
      {},
      {
        id: 'profile-activation-resolve',
        className: 'settings-button persistence-primary',
        disabled: !projection.activation.canResolvePending,
        attributes: {
          'data-profile-activation-action': 'resolve',
          'data-resolve-at-tick': pending.resolveAtTick,
          'aria-disabled': String(!projection.activation.canResolvePending),
          ...(projection.activation.canResolvePending ? {} : { title: `TICK_NOT_REACHED — simulation must reach tick ${pending.resolveAtTick} (current ${projection.tick})` }),
        },
      },
    );
    pendingBox.appendChild(resolveButton);
    activationSection.appendChild(pendingBox);
  }
  const activationResult = projection.activation.lastResult;
  if (activationResult) {
    const box = createNode(doc, 'div', {
      id: 'profile-activation-result',
      className: activationResult.ok ? 'persistence-result' : 'persistence-error',
      attrs: {
        role: activationResult.ok && !activationResult.pending ? 'status' : (activationResult.ok ? 'status' : 'alert'),
        'aria-live': activationResult.ok ? 'polite' : 'assertive',
        'data-ok': String(activationResult.ok),
        'data-status': activationResult.status ?? '',
        'data-code': activationResult.code ?? '',
        'data-reason': activationResult.reason ?? '',
        'data-activated': String(activationResult.activated),
        'data-persisted': String(activationResult.persisted),
        'data-learning-epoch': activationResult.learningEpoch ?? '',
        'data-physical-unchanged': String(activationResult.physicalStateUnchanged),
        'data-progression-calls': activationResult.progressionCalls,
        'data-barrier-code': activationResult.barrierCode ?? '',
      },
    });
    box.appendChild(line(doc, activationResult.text));
    if (activationResult.committed) {
      box.appendChild(line(doc, `Activation committed: profile ${activationResult.profileId} version ${activationResult.versionId} · sequence ${activationResult.sequence ?? 'n/a'} · learningEpoch ${activationResult.previousLearningEpoch ?? 'n/a'} → ${activationResult.learningEpoch ?? 'n/a'} · closed segment ${activationResult.closedSegmentId ?? 'none'} · opened ${activationResult.openedSegmentId ?? 'none'} · physicalStateUnchanged=${activationResult.physicalStateUnchanged} (no vehicle teleport) · progressionCalls=${activationResult.progressionCalls}`));
    } else if (activationResult.pending) {
      box.appendChild(line(doc, `Durable write: none yet (activated=false, persisted=false). Resolve at tick ${activationResult.resolveAtTick ?? 'n/a'}.`));
    } else if (!activationResult.ok) {
      box.appendChild(line(doc, `Refusal: code=${activationResult.code}${activationResult.reason ? ` reason=${activationResult.reason}` : ''}${activationResult.barrierCode ? ` barrier=${activationResult.barrierCode}` : ''} · activated=false · persisted=false · stale=${activationResult.stale} · late=${activationResult.late} · barrierRejected=${activationResult.barrierRejected}. No durable activation pointer or epoch was written.`));
    }
    activationSection.appendChild(box);
  }
  const versions = importResult && importResult.ok === true && Array.isArray(importResult.versions)
    ? importResult.versions
    : (preview ? preview.versions : []);
  if (versions.length === 0) {
    activationSection.appendChild(line(doc, 'No stored/imported profile versions are available for explicit activation yet — preview and confirm a profile import first.'));
  } else {
    const list = createNode(doc, 'div', { id: 'profile-activation-versions', className: 'persistence-list' });
    for (const version of versions) {
      const safe = safeIdPart(version.versionId);
      const row = createNode(doc, 'div', {
        id: `profile-activation-row-${safe}`,
        className: 'persistence-card',
        attrs: {
          'data-version-id': version.versionId ?? '',
          'data-profile-id': importResult?.profileId ?? preview?.profileId ?? '',
          'data-confirm-armed': String(wrapper._activationArmed === version.versionId),
        },
      });
      row.appendChild(line(doc, `Version ${version.versionId} · parent ${version.parentVersionId ?? 'none'} · depth ${version.depth} · ${version.sourceCategory ?? 'unknown'} · checksum ${version.checksum ?? 'n/a'} · changes ${version.changesCount ?? 0}`));
      const armButton = createNode(doc, 'button', {
        id: `profile-activation-arm-${safe}`,
        className: 'settings-button persistence-arm',
        text: `Activate ${version.versionId}…`,
        attrs: {
          type: 'button',
          'data-profile-activation-action': 'arm',
          'data-version-id': version.versionId ?? '',
        },
      });
      const confirmGroup = createNode(doc, 'div', {
        id: `profile-activation-confirm-group-${safe}`,
        className: 'persistence-confirm',
        attrs: { role: 'group', 'aria-label': `Confirm activation of ${version.versionId}`, 'data-version-id': version.versionId ?? '' },
      });
      confirmGroup.hidden = true;
      confirmGroup.appendChild(createNode(doc, 'p', {
        className: 'persistence-warning',
        text: `Confirm activation of ${importResult?.profileId ?? preview?.profileId}/${version.versionId}? Activation is a separate explicit step: the learning epoch rotates, the open segment closes PROFILE_CHANGE, old-epoch jobs are invalidated and one common fleet activation is published. Vehicles are not teleported; progression calls are 0; the durable activation pointer and epoch are written only after the barrier commits.`,
      }));
      const confirmButton = ui.intentButton(
        `Confirm activate ${version.versionId}`,
        'activateProfile',
        { profileId: importResult?.profileId ?? preview?.profileId ?? null, versionId: version.versionId },
        {
          id: `profile-activation-confirm-${safe}`,
          className: 'settings-button persistence-confirm-button',
          attributes: { 'data-profile-activation-action': 'confirm', 'data-version-id': version.versionId ?? '' },
        },
      );
      const cancelButton = ui.button(PERSISTENCE_PANEL_LABELS.CANCEL, {
        id: `profile-activation-cancel-${safe}`,
        className: 'settings-button persistence-cancel',
        attributes: { 'data-profile-activation-action': 'cancel-confirm', 'data-version-id': version.versionId ?? '' },
        onClick: () => {
          wrapper._activationArmed = null;
          confirmGroup.hidden = true;
          armButton.hidden = false;
          row.setAttribute('data-confirm-armed', 'false');
          safeFocus(armButton);
          if (panelRef() && panelRef().isOpen) panelRef().setStatus('Cancelled — profile activation not confirmed.');
        },
      });
      append(confirmGroup, confirmButton, cancelButton);
      wrapper._helpers.addLocalListener(armButton, 'click', () => {
        wrapper._activationArmed = version.versionId;
        for (const other of [...list.children]) {
          other.setAttribute('data-confirm-armed', 'false');
          const otherChildren = [...other.children];
          const otherGroup = otherChildren.find((child) => child.className === 'persistence-confirm');
          const otherArm = otherChildren.find((child) => child.id && child.id.startsWith('profile-activation-arm-'));
          if (otherGroup) otherGroup.hidden = true;
          if (otherArm) otherArm.hidden = false;
        }
        armButton.hidden = true;
        confirmGroup.hidden = false;
        row.setAttribute('data-confirm-armed', 'true');
        if (panelRef() && panelRef().isOpen) panelRef().setStatus(`Confirmation required — activate ${importResult?.profileId ?? preview?.profileId}/${version.versionId}. Explicit confirmation is required.`);
        safeFocus(confirmButton);
      });
      if (wrapper._activationArmed === version.versionId) {
        armButton.hidden = true;
        confirmGroup.hidden = false;
      }
      append(row, armButton, confirmGroup);
      list.appendChild(row);
    }
    activationSection.appendChild(list);
  }
  ui.add(activationSection);

  if (projection.importError) ui.setStatus(`Profile import failed: ${formatFailure(projection.importError)}`);
  else if (projection.importResult?.ok) ui.setStatus(projection.importResult.text);
  else if (projection.activation.lastResult) ui.setStatus(projection.activation.lastResult.text);
  else if (projection.activation.lastError) ui.setStatus(`Activation refused: ${formatFailure(projection.activation.lastError)}`);
  else if (projection.importPreview) ui.setStatus(`Profile preview ready (${projection.importPreview.checksum}) — import does not activate and requires confirmation.`);
  else ui.setStatus('Import profile ready.');
}

/* -------------------------------------------------------------------------- */
/* Panel wrapper factory                                                      */
/* -------------------------------------------------------------------------- */

function skippedClosed() {
  return freezeDeep({
    code: PERSISTENCE_UI_CODES.SKIPPED_CLOSED,
    reads: 0,
    renders: 0,
    changed: false,
    tick: null,
  });
}

/**
 * Mount the four persistence dialogs on the shared PBI 336 panel host with no
 * trigger-bar buttons (the pause menu exposes separate rows). Hidden dialogs
 * add no listeners and do zero reads; Escape/Tab/focus restore remain owned by
 * the host and the pause-focus port.
 */
export function createPersistencePanels(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createPersistencePanels requires { host, savefileService, profileService }');
  const { host, savefileService, profileService } = options;
  if (!host || typeof host.createPanel !== 'function') throw new TypeError('createPersistencePanels requires a panel host');
  if (!savefileService || typeof savefileService.read !== 'function' || typeof savefileService.startExport !== 'function') {
    throw new TypeError('createPersistencePanels requires the savefile UI service');
  }
  if (!profileService || typeof profileService.read !== 'function' || typeof profileService.exportProfile !== 'function') {
    throw new TypeError('createPersistencePanels requires the profile transfer UI service');
  }

  const saveRefs = { panel: null };
  const loadRefs = { panel: null };
  const profileExportRefs = { panel: null };
  const profileImportRefs = { panel: null };

  function makeWrapper(id, refs, service, kind) {
    const wrapper = {
      id,
      kind,
      panel: null,
      service,
      _lastTick: 0,
      _helpers: null,
      _loadText: '',
      _previewText: '',
      _loadArmed: false,
      _profileText: '',
      _profileArmed: false,
      _activationArmed: null,
      refresh(tick) {
        if (!wrapper.panel || !wrapper.panel.isOpen) return skippedClosed();
        return wrapper.panel.refresh(tick === undefined ? (wrapper._lastTick + PERSISTENCE_UI_REFRESH_TICKS) : tick);
      },
      update(tick) {
        return wrapper.panel ? wrapper.panel.update(tick) : skippedClosed();
      },
      stats() {
        return freezeDeep({
          id,
          open: Boolean(wrapper.panel && wrapper.panel.isOpen),
          host: wrapper.panel ? wrapper.panel.stats() : null,
          service: service.stats ? service.stats() : null,
          globalListeners: 0,
          keyListeners: 0,
        });
      },
      dispose() {
        if (wrapper._helpers) wrapper._helpers.cleanupListeners();
        return wrapper.panel ? wrapper.panel.dispose() : { ok: true, code: 'DISPOSED', panelId: id };
      },
    };
    refs.panel = wrapper;
    return wrapper;
  }

  const saveWrapper = makeWrapper(PERSISTENCE_PANEL_IDS.SAVE_GAME, saveRefs, savefileService, 'save');
  const loadWrapper = makeWrapper(PERSISTENCE_PANEL_IDS.LOAD_GAME, loadRefs, savefileService, 'load');
  const profileExportWrapper = makeWrapper(PERSISTENCE_PANEL_IDS.PROFILE_EXPORT, profileExportRefs, profileService, 'profile-export');
  const profileImportWrapper = makeWrapper(PERSISTENCE_PANEL_IDS.PROFILE_IMPORT, profileImportRefs, profileService, 'profile-import');

  wireServiceNotifier(savefileService, [
    [saveWrapper, () => saveWrapper.panel],
    [loadWrapper, () => loadWrapper.panel],
  ]);
  saveWrapper.panel = host.createPanel({
    id: PERSISTENCE_PANEL_IDS.SAVE_GAME,
    title: PERSISTENCE_PANEL_LABELS.SAVE_GAME_TITLE,
    description: PERSISTENCE_PANEL_LABELS.SAVE_GAME_DESCRIPTION,
    trigger: false,
    read: (args) => {
      const tick = args && isNonNegativeInt(args.tick) ? args.tick : null;
      if (tick !== null) saveWrapper._lastTick = tick;
      return savefileService.read({ tick: tick === null ? undefined : tick });
    },
    render: (projection, ui) => renderSaveGamePanel(projection, ui, saveWrapper, () => saveWrapper.panel, savefileService),
    intents: {
      startExport: () => savefileService.startExport(),
      cancelExport: () => savefileService.cancelExport(),
    },
    initialFocus: (dialog) => dialog.querySelector?.('#save-game-start') ?? null,
  });

  loadWrapper.panel = host.createPanel({
    id: PERSISTENCE_PANEL_IDS.LOAD_GAME,
    title: PERSISTENCE_PANEL_LABELS.LOAD_GAME_TITLE,
    description: PERSISTENCE_PANEL_LABELS.LOAD_GAME_DESCRIPTION,
    trigger: false,
    read: (args) => {
      const tick = args && isNonNegativeInt(args.tick) ? args.tick : null;
      if (tick !== null) loadWrapper._lastTick = tick;
      return savefileService.read({ tick: tick === null ? undefined : tick });
    },
    render: (projection, ui) => renderLoadGamePanel(projection, ui, loadWrapper, () => loadWrapper.panel, savefileService),
    intents: {
      preview: (payload) => {
        const text = payload && typeof payload.getText === 'function' ? payload.getText() : (payload?.text ?? loadWrapper._loadText);
        loadWrapper._loadText = typeof text === 'string' ? text : '';
        loadWrapper._previewText = loadWrapper._loadText;
        loadWrapper._loadArmed = false;
        return savefileService.previewText(loadWrapper._loadText);
      },
      confirmImport: async (payload) => {
        const text = payload && typeof payload.getText === 'function' ? payload.getText() : (payload?.text ?? loadWrapper._loadText);
        loadWrapper._loadText = typeof text === 'string' ? text : loadWrapper._loadText;
        loadWrapper._loadArmed = false;
        const raw = await savefileService.confirmImport(loadWrapper._loadText, payload || {});
        const failure = raw && raw.ok === false ? normalizeFailure(raw, 'IMPORT', 'IMPORT') : null;
        const outcome = raw && raw.ok === true
          ? {
            ok: true,
            code: raw.status ?? 'IMPORTED',
            status: raw.status ?? 'IMPORTED',
            message: `IMPORTED — xpDelta ${raw.xpDelta ?? 0}; daily rewards ${raw.dailyRewardCount ?? 0}; launch ${raw.launch?.launch ?? 'PAUSED_AUTO'}`,
            result: raw,
          }
          : {
            ok: false,
            code: failure?.code ?? 'IMPORT_FAILED',
            reason: failure?.reason ?? null,
            message: formatFailure(failure ?? raw),
            result: raw,
          };
        return outcome;
      },
      cancelImport: () => savefileService.cancelImport(),
    },
    initialFocus: (dialog) => dialog.querySelector?.('#load-game-text') ?? dialog.querySelector?.('#load-game-preview-button') ?? null,
  });

  wireServiceNotifier(profileService, [
    [profileExportWrapper, () => profileExportWrapper.panel],
    [profileImportWrapper, () => profileImportWrapper.panel],
  ]);
  profileExportWrapper.panel = host.createPanel({
    id: PERSISTENCE_PANEL_IDS.PROFILE_EXPORT,
    title: PERSISTENCE_PANEL_LABELS.PROFILE_EXPORT_TITLE,
    description: PERSISTENCE_PANEL_LABELS.PROFILE_EXPORT_DESCRIPTION,
    trigger: false,
    read: (args) => {
      const tick = args && isNonNegativeInt(args.tick) ? args.tick : null;
      if (tick !== null) profileExportWrapper._lastTick = tick;
      return profileService.read({ tick: tick === null ? undefined : tick });
    },
    render: (projection, ui) => renderProfileExportPanel(projection, ui, profileExportWrapper, () => profileExportWrapper.panel, profileService),
    intents: {
      exportProfile: async () => {
        const raw = await profileService.exportProfile();
        if (raw && raw.ok === true) {
          return {
            ok: true,
            code: 'PROFILE_EXPORTED',
            status: raw.status ?? 'BUILT',
            message: `Profile export ready — checksum ${raw.checksum ?? 'n/a'}. Separate from saving the game.`,
            result: raw,
          };
        }
        const failure = normalizeFailure(raw, 'PROFILE_EXPORT', 'EXPORT_PROFILE');
        return { ok: false, code: failure.code, reason: failure.reason, message: formatFailure(failure) };
      },
    },
    initialFocus: (dialog) => dialog.querySelector?.('#profile-export-start') ?? null,
  });

  profileImportWrapper.panel = host.createPanel({
    id: PERSISTENCE_PANEL_IDS.PROFILE_IMPORT,
    title: PERSISTENCE_PANEL_LABELS.PROFILE_IMPORT_TITLE,
    description: PERSISTENCE_PANEL_LABELS.PROFILE_IMPORT_DESCRIPTION,
    trigger: false,
    read: (args) => {
      const tick = args && isNonNegativeInt(args.tick) ? args.tick : null;
      if (tick !== null) profileImportWrapper._lastTick = tick;
      return profileService.read({ tick: tick === null ? undefined : tick });
    },
    render: (projection, ui) => renderProfileImportPanel(projection, ui, profileImportWrapper, () => profileImportWrapper.panel, profileService),
    intents: {
      previewImport: (payload) => {
        const text = payload && typeof payload.getText === 'function' ? payload.getText() : (payload?.text ?? profileImportWrapper._profileText);
        profileImportWrapper._profileText = typeof text === 'string' ? text : '';
        profileImportWrapper._previewText = profileImportWrapper._profileText;
        profileImportWrapper._profileArmed = false;
        profileImportWrapper._activationArmed = null;
        return profileService.previewImport(profileImportWrapper._profileText);
      },
      confirmImportProfile: async (payload) => {
        const text = payload && typeof payload.getText === 'function' ? payload.getText() : (payload?.text ?? profileImportWrapper._profileText);
        profileImportWrapper._profileText = typeof text === 'string' ? text : profileImportWrapper._profileText;
        profileImportWrapper._profileArmed = false;
        const raw = await profileService.confirmImport(profileImportWrapper._profileText);
        if (raw && raw.ok === true) {
          return {
            ok: true,
            code: raw.status ?? 'IMPORTED',
            status: raw.status ?? 'IMPORTED',
            message: `Imported ${raw.importedCount ?? 0} new version(s); activated=false, activation=null; progress/settings/economy untouched.`,
            result: raw,
          };
        }
        const failure = normalizeFailure(raw, 'PROFILE_IMPORT', 'IMPORT_PROFILE');
        return { ok: false, code: failure.code, reason: failure.reason, message: formatFailure(failure) };
      },
      activateProfile: async (payload) => {
        profileImportWrapper._activationArmed = null;
        const raw = await profileService.activateProfile({ profileId: payload?.profileId, versionId: payload?.versionId });
        const projected = projectActivationResult(raw);
        return {
          ok: raw?.ok === true,
          code: raw?.ok === true ? (raw.status ?? 'ACCEPTED') : (raw?.code ?? 'IMPORT_BARRIER_REJECTED'),
          reason: raw?.reason ?? null,
          message: projected?.text ?? String(raw?.message ?? ''),
          result: raw,
        };
      },
      resolveActivation: async () => {
        const raw = await profileService.resolvePendingActivation();
        const projected = projectActivationResult(raw);
        return {
          ok: raw?.ok === true,
          code: raw?.ok === true ? (raw.status ?? 'PENDING') : (raw?.code ?? 'IMPORT_BARRIER_REJECTED'),
          reason: raw?.reason ?? null,
          message: projected?.text ?? String(raw?.message ?? ''),
          result: raw,
        };
      },
    },
    initialFocus: (dialog) => dialog.querySelector?.('#profile-import-text') ?? dialog.querySelector?.('#profile-import-preview-button') ?? null,
  });

  const wrappers = {
    saveGame: saveWrapper,
    loadGame: loadWrapper,
    profileExport: profileExportWrapper,
    profileImport: profileImportWrapper,
  };
  const byId = new Map([
    [PERSISTENCE_PANEL_IDS.SAVE_GAME, saveWrapper],
    [PERSISTENCE_PANEL_IDS.LOAD_GAME, loadWrapper],
    [PERSISTENCE_PANEL_IDS.PROFILE_EXPORT, profileExportWrapper],
    [PERSISTENCE_PANEL_IDS.PROFILE_IMPORT, profileImportWrapper],
  ]);

  function open(id, openOptions = {}) {
    const wrapper = byId.get(id);
    if (!wrapper) return freezeDeep({ ok: false, code: 'UNKNOWN_PANEL', panelId: id ?? null });
    return host.open(id, openOptions);
  }

  function toggle(id, toggleOptions = {}) {
    const wrapper = byId.get(id);
    if (!wrapper) return freezeDeep({ ok: false, code: 'UNKNOWN_PANEL', panelId: id ?? null });
    return host.toggle(id, toggleOptions);
  }

  function close(id, reason) {
    const wrapper = byId.get(id);
    if (!wrapper) return freezeDeep({ ok: false, code: 'UNKNOWN_PANEL', panelId: id ?? null });
    return reason === undefined ? host.close(id) : host.close(id, reason);
  }

  function dispose() {
    for (const wrapper of Object.values(wrappers)) wrapper.dispose();
    return true;
  }

  function stats() {
    return freezeDeep({
      version: PERSISTENCE_UI_VERSION,
      panelIds: [...byId.keys()],
      activePanelId: host.active ? host.active.id : null,
      globalListeners: 0,
      keyListeners: 0,
      savefile: savefileService.stats ? savefileService.stats() : null,
      profile: profileService.stats ? profileService.stats() : null,
      panels: Object.fromEntries(Object.entries(wrappers).map(([name, wrapper]) => [name, wrapper.panel.stats()])),
    });
  }

  return Object.freeze({
    version: PERSISTENCE_UI_VERSION,
    ...wrappers,
    savePanel: saveWrapper,
    loadPanel: loadWrapper,
    profileExportPanel: profileExportWrapper,
    profileImportPanel: profileImportWrapper,
    panelIds: [...byId.keys()],
    open,
    toggle,
    close,
    stats,
    dispose,
    isKnownPanelId: (id) => typeof id === 'string' && (PANEL_ID_SET.has(id) || byId.has(id)),
  });
}
