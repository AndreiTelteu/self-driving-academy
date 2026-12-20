/**
 * Missions, tutorial, daily, progress/XP and challenge panels (PBI 350).
 *
 * Responsibility: project the real read models of the campaign/tutorial
 * (`src/sim/campaign.js`, `src/sim/tutorial.js`), daily mission
 * (`src/sim/daily.js`), player progression (`src/sim/progress.js`) and challenge
 * director (`src/sim/challenge-director.js`) domains into a single accessible
 * read-only dialog on the shared PBI 336 panel host, plus a UI service that
 * forwards native button intents to the real domain ports and reports the
 * real result/refusal/duplicate codes.
 * Invariants: no panel recomputes objectives, XP balances, levels or verdicts
 * and no panel invents data; every projection copies real read-model fields
 * (including the applied definition version, authored rewards, settlement
 * verdicts, reaction lines and refusal reasons). Closed panels do zero reads
 * and renders; open panels refresh at most at 10 Hz (12 fixed ticks at 120 Hz)
 * and post-intent state changes re-read once inside that same refresh gate.
 * Panels add no `window`/`document` listeners and no globals, never write
 * storage or timers, and never promise lost XP, penalties or ungranted
 * rewards.
 * Contract: `projectCampaignReadModel(model)`, `projectTutorialReadModel(model)`,
 * `projectDailyReadModel(model)`, `projectProgressReadModel(model)`,
 * `projectChallengesReadModel(panelModel)` and
 * `buildMissionsProjection({ campaign, tutorial, daily, progress, director,
 * tick? })` are pure projection helpers;
 * `createMissionsUiService({ campaign, tutorial, daily, progress, director,
 * getWorld?, world?, getTick? })` returns { read, stats, world, ...intents };
 * `createMissionsPanel({ host, service })` mounts the dialog on a panel host.
 * Exports: constants, closed panel/UI codes, pure projection helpers, service
 * and panel factories.
 */
import { PANEL_CLOSE_REASONS } from './panels.js';
import { challengeFastRetry } from '../sim/challenge-director.js';
import { microXpToXp } from '../sim/progress.js';

export const MISSIONS_PANEL_ID = 'missions';
/** Free base command key documented for the missions/progress dialog. */
export const MISSIONS_PANEL_HOTKEY = 'F4';
export const MISSIONS_UI_TICK_HZ = 120;
export const MISSIONS_UI_REFRESH_HZ = 10;
export const MISSIONS_UI_REFRESH_TICKS = 12;
export const MISSIONS_PANEL_MAX_PROGRESS_HISTORY = 12;
export const MISSIONS_PANEL_MAX_CHALLENGE_RECORDS = 32;

export const MISSIONS_UI_CODES = Object.freeze({
  UPDATED: 'UPDATED',
  SKIPPED_UNCHANGED: 'SKIPPED_UNCHANGED',
  SKIPPED_THROTTLED: 'SKIPPED_THROTTLED',
  READ_MODEL_UNAVAILABLE: 'READ_MODEL_UNAVAILABLE',
  INVALID_RESPONSE: 'INVALID_RESPONSE',
  DOMAIN_THREW: 'DOMAIN_THREW',
  REFUSED: 'REFUSED',
  DUPLICATE: 'DUPLICATE',
  CONTINUE_DRIVING: 'CONTINUE_DRIVING',
  NO_REWARDS_GRANTED: 'NO_REWARDS_GRANTED',
  CREDITED: 'CREDITED',
});

export const MISSIONS_PANEL_LABELS = Object.freeze({
  CAMPAIGN: 'Campaign',
  COMFORT: 'Standalone comfort mission',
  TUTORIAL: 'Tutorial',
  DAILY: 'Daily missions',
  PROGRESS: 'Progress & XP',
  CHALLENGES: 'Challenges',
});

/* -------------------------------------------------------------------------- */
/* Generic pure helpers                                                       */
/* -------------------------------------------------------------------------- */

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function cloneFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return null;
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    out = value.map((item) => cloneFreeze(item, seen));
    seen.delete(value);
    return Object.freeze(out);
  }
  out = {};
  for (const key of Object.keys(value)) {
    out[key] = cloneFreeze(value[key], seen);
  }
  seen.delete(value);
  return Object.freeze(out);
}

function freezeOutcome(value) {
  return cloneFreeze(value);
}

function trimmedNumberText(value) {
  if (!Number.isFinite(value)) return 'n/a';
  if (Object.is(value, -0)) return '0';
  return String(Number(value.toFixed(6)));
}

export function formatXpMicro(microXp) {
  if (typeof microXp !== 'number' || !Number.isFinite(microXp)) return 'n/a';
  let xp;
  try {
    xp = microXpToXp(microXp);
  } catch {
    return `${microXp} micro-XP`;
  }
  return `${trimmedNumberText(xp)} XP`;
}

export function formatMicroXp(microXp) {
  if (typeof microXp !== 'number' || !Number.isFinite(microXp)) return 'n/a';
  return `${microXp} micro-XP`;
}

export function formatList(values, separator = ', ') {
  if (!Array.isArray(values) || values.length === 0) return 'none';
  return values.map((value) => (typeof value === 'string' ? value : JSON.stringify(value))).join(separator);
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
/* Pure pattern projections                                                   */
/* -------------------------------------------------------------------------- */

function unavailableProjection(extra = {}) {
  return freezeOutcome({
    ok: false,
    code: MISSIONS_UI_CODES.READ_MODEL_UNAVAILABLE,
    reason: MISSIONS_UI_CODES.READ_MODEL_UNAVAILABLE,
    ...extra,
  });
}

function projectRewardRow(reward) {
  if (!isPlainObject(reward)) return null;
  const out = cloneFreeze(reward);
  if (typeof reward.amountMicroXp === 'number') {
    return freezeOutcome({
      ...out,
      amountText: formatXpMicro(reward.amountMicroXp),
    });
  }
  return out;
}

function projectCampaignStage(row) {
  const objectives = Array.isArray(row.objectives) ? row.objectives.map((objective) => cloneFreeze(objective)) : [];
  const rewards = Array.isArray(row.rewards) ? row.rewards.map(projectRewardRow).filter(Boolean) : [];
  const replay = isPlainObject(row.replay) ? cloneFreeze(row.replay) : (isPlainObject(row.replayPolicy) ? cloneFreeze(row.replayPolicy) : null);
  return freezeOutcome({
    stage: row.stage ?? null,
    comfort: row.comfort === true,
    missionId: row.missionId ?? null,
    namespace: row.namespace ?? null,
    titleKey: row.titleKey ?? null,
    descriptionKey: row.descriptionKey ?? null,
    definitionVersion: row.definitionVersion ?? null,
    state: row.state ?? null,
    unlocked: row.unlocked === true,
    completed: row.completed === true,
    completedTick: row.completedTick ?? null,
    prerequisites: cloneFreeze(row.prerequisites ?? []),
    missingPrerequisites: cloneFreeze(row.missingPrerequisites ?? []),
    windowTicks: row.windowTicks ?? null,
    incidentBudget: row.incidentBudget ?? null,
    replay,
    replayPolicy: replay,
    objectives: Object.freeze(objectives),
    rewards: Object.freeze(rewards),
    attempts: row.attempts ?? 0,
    attempt: row.attempt ?? 0,
    nextAttempt: row.nextAttempt ?? null,
    maxAttempts: row.maxAttempts ?? null,
    instanceId: row.instanceId ?? null,
    trackerState: row.trackerState ?? null,
    lastAttemptStatus: row.lastAttemptStatus ?? null,
    lastAttemptReplay: row.lastAttemptReplay === true,
    startedTick: row.startedTick ?? null,
    deadlineTick: row.deadlineTick ?? null,
    closedTick: row.closedTick ?? null,
    failureReason: row.failureReason ?? null,
    settlement: row.settlement === undefined ? null : cloneFreeze(row.settlement),
    settlementError: row.settlementError === undefined ? null : cloneFreeze(row.settlementError),
    gate: row.gate === undefined ? null : cloneFreeze(row.gate),
    rewardsGranted: cloneFreeze(row.rewardsGranted ?? []),
  });
}

/**
 * Project the real campaign read model (`campaign.readModel()`). Every row
 * copies the domain fields verbatim (including the applied definition version,
 * authored objectives/rewards, replay policy, gate evidence counts, settlement
 * verdict and failure reason); no state is computed or inferred here.
 */
export function projectCampaignReadModel(model) {
  if (!isPlainObject(model) || !Array.isArray(model.stages)) {
    return unavailableProjection({ stages: Object.freeze([]), comfort: null, summary: null });
  }
  const stages = model.stages.map(projectCampaignStage);
  const comfort = isPlainObject(model.comfort) ? projectCampaignStage(model.comfort) : null;
  const summary = freezeOutcome({
    schema: model.schema ?? null,
    version: model.version ?? null,
    schemaVersion: model.schemaVersion ?? null,
    tickHz: model.tickHz ?? null,
    tick: model.tick ?? null,
    namespace: model.namespace ?? null,
    comfortNamespace: model.comfortNamespace ?? null,
    definitionVersion: model.definitionVersion ?? null,
    catalogDigest: model.catalogDigest ?? null,
    stageCount: model.stageCount ?? stages.length,
    completedStages: model.completedStages ?? null,
    currentStage: model.currentStage ?? null,
    campaignComplete: model.campaignComplete === true,
    journalOperations: model.journalOperations ?? null,
    journalLimit: model.journalLimit ?? null,
    rewardsGranted: model.rewardsGranted ?? null,
    capabilities: cloneFreeze(model.capabilities ?? []),
    counters: cloneFreeze(model.counters ?? null),
  });
  return freezeOutcome({
    ok: true,
    schema: model.schema ?? null,
    tick: model.tick ?? null,
    definitionVersion: model.definitionVersion ?? null,
    summary,
    stages: Object.freeze(stages),
    comfort,
  });
}

/**
 * Project the real tutorial read model (`tutorial.readModel()`). Steps keep
 * their real statuses/evidence and structural zero-write counters.
 */
export function projectTutorialReadModel(model) {
  if (!isPlainObject(model) || !Array.isArray(model.steps)) {
    return unavailableProjection({ steps: Object.freeze([]), summary: null });
  }
  const steps = model.steps.map((step) => freezeOutcome({
    stepId: step.stepId ?? null,
    status: step.status ?? null,
    evidenceIds: cloneFreeze(step.evidenceIds ?? []),
  }));
  const summary = freezeOutcome({
    schema: model.schema ?? null,
    version: model.version ?? null,
    tutorialId: model.tutorialId ?? null,
    namespace: model.namespace ?? null,
    started: model.started === true,
    instanceId: model.instanceId ?? null,
    attempt: model.attempt ?? 0,
    attemptsStarted: model.attemptsStarted ?? 0,
    maxAttempts: model.maxAttempts ?? null,
    state: model.state ?? null,
    currentStep: model.currentStep ?? null,
    stepIndex: model.stepIndex ?? 0,
    stepCount: model.stepCount ?? steps.length,
    completed: model.completed === true,
    completedBy: model.completedBy ?? null,
    selectedTaxiId: model.selectedTaxiId ?? null,
    selectedTaxiKind: model.selectedTaxiKind ?? null,
    activeRide: model.activeRide ? cloneFreeze(model.activeRide) : null,
    completedRide: model.completedRide ? cloneFreeze(model.completedRide) : null,
    refusedLearning: model.refusedLearning ?? 0,
    evidenceOnlyProfileActivations: cloneFreeze(model.evidenceOnlyProfileActivations ?? []),
    startedTick: model.startedTick ?? null,
    completedTick: model.completedTick ?? null,
    tick: model.tick ?? null,
    profileWrites: model.profileWrites ?? 0,
    learningJobs: model.learningJobs ?? 0,
    xpWrites: model.xpWrites ?? 0,
    sideEffects: cloneFreeze(model.sideEffects ?? null),
  });
  return freezeOutcome({
    ok: true,
    schema: model.schema ?? null,
    tick: model.tick ?? null,
    summary,
    steps: Object.freeze(steps),
  });
}

function projectDailyRow(row) {
  const reward = row.reward ? cloneFreeze(row.reward) : null;
  return freezeOutcome({
    instanceId: row.instanceId ?? null,
    slot: row.slot ?? null,
    templateId: row.templateId ?? null,
    family: row.family ?? null,
    source: row.source ?? null,
    bridgeTemplateId: row.bridgeTemplateId ?? null,
    titleKey: row.titleKey ?? null,
    descriptionKey: row.descriptionKey ?? null,
    objectiveType: row.objectiveType ?? null,
    target: row.target ?? null,
    zone: row.zone ?? null,
    controlRequirement: row.controlRequirement ?? null,
    learningKey: row.learningKey ?? null,
    allowsManual: row.allowsManual === true,
    minRating: row.minRating ?? null,
    requireComfort: row.requireComfort === true,
    windowTicks: row.windowTicks ?? null,
    incidentBudget: row.incidentBudget ?? null,
    mixedProportion: row.mixedProportion ?? null,
    objective: row.objective === undefined ? null : cloneFreeze(row.objective),
    state: row.state ?? null,
    progress: row.progress ?? 0,
    remaining: row.remaining ?? null,
    completed: row.completed === true,
    failed: row.failed === true,
    expired: row.expired === true,
    startedTick: row.startedTick ?? null,
    deadlineTick: row.deadlineTick ?? null,
    completedTick: row.completedTick ?? null,
    closedTick: row.closedTick ?? null,
    closeReason: row.closeReason ?? null,
    expiredAtMs: row.expiredAtMs ?? null,
    incidents: row.incidents ?? 0,
    modeMismatches: row.modeMismatches ?? 0,
    lastRideDurationTicks: row.lastRideDurationTicks ?? null,
    lastRide: row.lastRide ? cloneFreeze(row.lastRide) : null,
    creditedRideIds: cloneFreeze(row.creditedRideIds ?? []),
    window: row.window ? cloneFreeze(row.window) : null,
    rewardPromised: projectRewardRow(row.rewardPromised),
    reward,
  });
}

/**
 * Project the real daily read model (`daily.readModel()`): calendar/timezone
 * fields, the three real rows with authored objectives/rewards/state/close
 * reasons, granted reward rows (or none) and capability drift/gaps.
 */
export function projectDailyReadModel(model) {
  if (!isPlainObject(model) || !Array.isArray(model.rows)) {
    return unavailableProjection({ rows: Object.freeze([]), rewards: Object.freeze([]), summary: null });
  }
  const rows = model.rows.map(projectDailyRow);
  const rewards = Array.isArray(model.rewards) ? model.rewards.map(projectRewardRow).filter(Boolean) : [];
  const set = isPlainObject(model.set) ? model.set : null;
  const summary = freezeOutcome({
    version: model.version ?? null,
    schemaVersion: model.schemaVersion ?? null,
    playerId: model.playerId ?? null,
    catalogDigest: model.catalogDigest ?? null,
    generatorVersion: model.generatorVersion ?? null,
    templateCatalogVersion: model.templateCatalogVersion ?? null,
    tick: model.tick ?? null,
    dailyDate: set ? (set.dailyDate ?? null) : null,
    calendarTimeZone: model.calendarTimeZone ?? (set ? set.calendarTimeZone ?? null : null),
    utcOffsetMinutes: model.utcOffsetMinutes ?? (set ? set.utcOffsetMinutes ?? null : null),
    resetAtMs: model.resetAtMs ?? (set ? set.expiresAt ?? null : null),
    dayState: model.dayState ?? null,
    generatedAtMs: set ? set.generatedAt ?? null : null,
    expiresAtMs: set ? set.expiresAt ?? null : null,
    seed: set ? set.seed ?? null : null,
    signature: set ? set.signature ?? null : null,
    capabilityGaps: cloneFreeze(model.capabilityGaps ?? []),
    capabilityDrift: model.capabilityDrift === undefined ? null : cloneFreeze(model.capabilityDrift),
    calendar: model.calendar === undefined ? null : cloneFreeze(model.calendar),
    openRides: cloneFreeze(model.openRides ?? []),
    binding: model.binding === undefined ? null : cloneFreeze(model.binding),
    historyDays: model.historyDays ?? 0,
    localClock: cloneFreeze(model.localClock ?? null),
    counters: cloneFreeze(model.counters ?? null),
  });
  return freezeOutcome({
    ok: true,
    tick: model.tick ?? null,
    summary,
    rows: Object.freeze(rows),
    rewards: Object.freeze(rewards),
    openRides: cloneFreeze(model.openRides ?? []),
    history: cloneFreeze(model.history ?? []),
  });
}

/**
 * Project the real PlayerProgress read model (`progress.readModel()`). The
 * balance, level, level progress and active time are copied verbatim; only the
 * newest 12 ledger entries are exposed for display (`historyEntries`).
 */
export function projectProgressReadModel(model) {
  if (!isPlainObject(model) || !isPlainObject(model.levelProgress) || !Array.isArray(model.entries)) {
    return unavailableProjection({ historyEntries: Object.freeze([]), summary: null });
  }
  const entries = model.entries;
  const historyEntries = entries
    .slice(-MISSIONS_PANEL_MAX_PROGRESS_HISTORY)
    .reverse()
    .map((entry) => freezeOutcome({
      ...cloneFreeze(entry),
      amountText: typeof entry.amountMicroXp === 'number' ? formatXpMicro(entry.amountMicroXp) : null,
      balanceAfterText: typeof entry.balanceAfterMicroXp === 'number'
        ? formatXpMicro(entry.balanceAfterMicroXp)
        : null,
    }));
  const summary = freezeOutcome({
    version: model.version ?? null,
    schemaVersion: model.schemaVersion ?? null,
    playerId: model.playerId ?? null,
    xpBalance: model.xpBalance ?? null,
    balanceMicroXp: model.balanceMicroXp ?? null,
    lifetimeXpEarned: model.lifetimeXpEarned ?? null,
    activePlayMs: model.activePlayMs ?? null,
    activePlaySeconds: model.activePlaySeconds ?? null,
    level: model.level ?? null,
    xpRuleVersion: model.xpRuleVersion ?? null,
    levelTableVersion: model.levelTableVersion ?? null,
    levelProgress: cloneFreeze(model.levelProgress),
    activeTime: cloneFreeze(model.activeTime ?? null),
    counters: cloneFreeze(model.counters ?? null),
    policy: cloneFreeze(model.policy ?? null),
    debits: model.debits ?? null,
    negativeCredits: model.negativeCredits ?? null,
    balanceIsSumOfEntries: model.balanceIsSumOfEntries === true,
    profileWrites: model.profileWrites ?? null,
    entryCount: entries.length,
    historyLimit: MISSIONS_PANEL_MAX_PROGRESS_HISTORY,
  });
  return freezeOutcome({
    ok: true,
    summary,
    historyEntries: Object.freeze(historyEntries),
  });
}

/**
 * Project the real challenge director panel read model (`director.panelView()`).
 * Attempts, offers, records, reactions, XP statements and action disabled
 * reasons are copied from the director; nothing is reconstructed locally.
 */
export function projectChallengesReadModel(panelModel) {
  if (!isPlainObject(panelModel) || !isPlainObject(panelModel.actions)) {
    return unavailableProjection({
      activeOffer: null,
      activeInstance: null,
      currentAttempt: null,
      lastResult: null,
      records: Object.freeze([]),
      templates: Object.freeze([]),
      families: Object.freeze([]),
      actions: null,
    });
  }
  const records = Array.isArray(panelModel.records)
    ? panelModel.records.slice(0, MISSIONS_PANEL_MAX_CHALLENGE_RECORDS).map((record) => cloneFreeze(record))
    : [];
  const templates = [];
  const seenTemplateIds = new Set();
  if (Array.isArray(panelModel.templates)) {
    for (const template of panelModel.templates) {
      if (!isPlainObject(template) || typeof template.templateId !== 'string'
        || template.templateId.length === 0 || seenTemplateIds.has(template.templateId)) {
        continue;
      }
      if (templates.length >= 64) break;
      seenTemplateIds.add(template.templateId);
      templates.push(cloneFreeze(template));
    }
  }
  const families = Array.isArray(panelModel.families)
    ? Object.freeze(panelModel.families.filter((family) => typeof family === 'string'))
    : Object.freeze([]);
  const summary = freezeOutcome({
    schemaVersion: panelModel.schemaVersion ?? null,
    directorId: panelModel.directorId ?? null,
    playerId: panelModel.playerId ?? null,
    seed: panelModel.seed ?? null,
    catalogId: panelModel.catalogId ?? null,
    catalogDigest: panelModel.catalogDigest ?? null,
    templateCount: templates.length,
    families,
    simulatedTick: panelModel.simulatedTick ?? null,
    hostTick: panelModel.hostTick ?? null,
    offersEnabled: panelModel.offersEnabled === true,
    cooldownUntilTick: panelModel.cooldownUntilTick ?? null,
    cooldownRemainingTicks: panelModel.cooldownRemainingTicks ?? null,
    offerDue: panelModel.offerDue === true,
    rewardKeysEvicted: panelModel.rewardKeysEvicted ?? 0,
    historyCodeUnits: panelModel.historyCodeUnits ?? 0,
    historyDropped: panelModel.historyDropped ?? 0,
    attemptsDropped: panelModel.attemptsDropped ?? 0,
    counters: cloneFreeze(panelModel.counters ?? null),
    limits: cloneFreeze(panelModel.limits ?? null),
    timings: cloneFreeze(panelModel.timings ?? null),
  });
  return freezeOutcome({
    ok: true,
    schemaVersion: panelModel.schemaVersion ?? null,
    summary,
    actions: cloneFreeze(panelModel.actions),
    activeOffer: panelModel.activeOffer ? cloneFreeze(panelModel.activeOffer) : null,
    activeInstance: panelModel.activeInstance ? cloneFreeze(panelModel.activeInstance) : null,
    currentAttempt: panelModel.currentAttempt ? cloneFreeze(panelModel.currentAttempt) : null,
    lastResult: panelModel.lastResult ? cloneFreeze(panelModel.lastResult) : null,
    records: Object.freeze(records),
    templates: Object.freeze(templates),
    families,
    rewardKeys: cloneFreeze(panelModel.rewardKeys ?? []),
    calendar: panelModel.calendar === undefined ? null : cloneFreeze(panelModel.calendar),
    history: cloneFreeze(panelModel.history ?? []),
    attemptsByTemplate: cloneFreeze(panelModel.attemptsByTemplate ?? {}),
    retainedAttempts: cloneFreeze(panelModel.retainedAttempts ?? []),
  });
}

/**
 * Read every real domain read model once and return one frozen combined
 * projection. The service calls this; tests may call it directly.
 */
export function buildMissionsProjection(input = {}) {
  if (!isPlainObject(input)) throw new TypeError('buildMissionsProjection requires an input object');
  const { campaign, tutorial, daily, progress, director } = input;
  if (!campaign || typeof campaign.readModel !== 'function') throw new TypeError('campaign domain readModel is required');
  if (!tutorial || typeof tutorial.readModel !== 'function') throw new TypeError('tutorial domain readModel is required');
  if (!daily || typeof daily.readModel !== 'function') throw new TypeError('daily domain readModel is required');
  if (!progress || typeof progress.readModel !== 'function') throw new TypeError('progress domain readModel is required');
  if (!director || typeof director.panelView !== 'function') throw new TypeError('challenge director panelView is required');
  const tick = Number.isSafeInteger(input.tick) && input.tick >= 0 ? input.tick : null;
  const campaignProjection = projectCampaignReadModel(campaign.readModel());
  const tutorialProjection = projectTutorialReadModel(tutorial.readModel());
  const dailyModel = daily.readModel();
  const dailyProjection = projectDailyReadModel(dailyModel);
  const progressProjection = projectProgressReadModel(progress.readModel());
  const challengesProjection = projectChallengesReadModel(director.panelView());
  return freezeOutcome({
    ok: campaignProjection.ok && tutorialProjection.ok && dailyProjection.ok
      && progressProjection.ok && challengesProjection.ok,
    tick,
    campaign: campaignProjection,
    tutorial: tutorialProjection,
    daily: dailyProjection,
    progress: progressProjection,
    challenges: challengesProjection,
  });
}

/* -------------------------------------------------------------------------- */
/* UI service over the real domains (intent ports)                            */
/* -------------------------------------------------------------------------- */

function outcomeSummary(kind, raw, info) {
  const { ok, code, reason, duplicate } = info;
  const reasonPart = reason && reason !== code ? ` [${reason}]` : '';
  const fieldPart = raw && typeof raw.field === 'string' && raw.field ? ` (field ${raw.field})` : '';
  if (!ok) {
    const extra = raw && raw.missingPrerequisite ? ` — missing prerequisite ${raw.missingPrerequisite}` : '';
    return `${code}${reasonPart}${fieldPart}${extra}`;
  }
  if (kind === 'campaignStart' || kind === 'campaignReplay') {
    const instance = raw && isPlainObject(raw.instance) ? raw.instance : null;
    const missionId = raw && raw.missionId ? raw.missionId : 'unknown-mission';
    return `${code} — ${missionId}${instance ? ` attempt ${instance.attempt} (${instance.instanceId}) state ${instance.state}` : ''}`;
  }
  if (kind === 'tutorialStart' || kind === 'tutorialPause' || kind === 'tutorialResume'
    || kind === 'tutorialRetry' || kind === 'tutorialSkipStep' || kind === 'tutorialSkipTutorial') {
    const parts = [code];
    if (raw.status) parts.push(`status ${raw.status}`);
    if (raw.currentStep) parts.push(`current step ${raw.currentStep}`);
    if (raw.step) parts.push(`step ${raw.step}`);
    if (raw.attempt) parts.push(`attempt ${raw.attempt}`);
    if (raw.completedBy) parts.push(`completedBy ${raw.completedBy}`);
    if (raw.alreadyPaused) parts.push('already paused');
    if (raw.alreadyActive) parts.push('already active');
    return parts.join(' — ');
  }
  if (kind === 'challengeAccept' || kind === 'challengeDecline' || kind === 'challengeRetry'
    || kind === 'challengeRequestOffer' || kind === 'challengeSetOffersEnabled') {
    const parts = [code];
    if (duplicate) parts.push('duplicate');
    if (raw.state) parts.push(`state ${raw.state}`);
    if (raw.terminalReason) parts.push(`reason ${raw.terminalReason}`);
    if (raw.offerId) parts.push(`offer ${raw.offerId}`);
    if (raw.instanceId) parts.push(`instance ${raw.instanceId}`);
    if (raw.offersEnabled !== undefined) parts.push(`offersEnabled ${raw.offersEnabled}`);
    if (raw.retracted === true) parts.push('offer retracted');
    if (raw.xpDelta !== undefined) parts.push(`xpDelta ${raw.xpDelta}`);
    if (raw.rewardGranted !== undefined) parts.push(`rewardGranted ${raw.rewardGranted}`);
    if (raw.reaction && typeof raw.reaction.text === 'string') parts.push(`reaction ${raw.reaction.tone}`);
    return parts.join(' — ');
  }
  return `${code}${reasonPart}${fieldPart}`;
}

function normalizeActionOutcome(kind, raw, extra = {}) {
  if (!isPlainObject(raw)) {
    return freezeOutcome({
      ok: false,
      code: MISSIONS_UI_CODES.INVALID_RESPONSE,
      reason: MISSIONS_UI_CODES.INVALID_RESPONSE,
      duplicate: false,
      status: 'REJECTED',
      message: `${MISSIONS_UI_CODES.INVALID_RESPONSE} — ${kind} returned no result`,
      ...extra,
    });
  }
  const ok = raw.ok === true;
  const duplicate = raw.duplicate === true || raw.status === 'DUPLICATE' || raw.reason === 'DUPLICATE';
  let code;
  let reason;
  if (!ok) {
    reason = typeof raw.reason === 'string' && raw.reason
      ? raw.reason
      : (typeof raw.code === 'string' && raw.code ? raw.code : (typeof raw.status === 'string' && raw.status ? raw.status : MISSIONS_UI_CODES.REFUSED));
    code = typeof raw.code === 'string' && raw.code ? raw.code : reason;
  } else {
    const defaultSuccess = kind === 'campaignStart'
      ? 'STARTED'
      : kind === 'campaignReplay'
        ? 'REPLAYED'
        : kind === 'challengeAccept'
          ? (raw.state ?? 'ACCEPTED')
          : kind === 'challengeDecline'
            ? (raw.state ?? 'DECLINED')
            : kind === 'challengeRetry'
              ? (raw.state ?? 'ACTIVE')
              : kind === 'challengeRequestOffer'
                ? (raw.state ?? 'OFFERED')
                : kind === 'challengeSetOffersEnabled'
                  ? (raw.offersEnabled === true ? 'OFFERS_ENABLED' : 'OFFERS_DISABLED')
                  : kind === 'challengeContinueDriving'
                    ? MISSIONS_UI_CODES.CONTINUE_DRIVING
                    : 'ACCEPTED';
    if (duplicate) {
      code = MISSIONS_UI_CODES.DUPLICATE;
      reason = typeof raw.reason === 'string' && raw.reason ? raw.reason : MISSIONS_UI_CODES.DUPLICATE;
    } else {
      code = typeof raw.code === 'string' && raw.code
        ? raw.code
        : (typeof raw.status === 'string' && raw.status ? raw.status : defaultSuccess);
      reason = typeof raw.reason === 'string' && raw.reason ? raw.reason : null;
    }
  }
  const status = typeof raw.status === 'string' && raw.status ? raw.status : (ok ? code : 'REFUSED');
  const info = { ok, code, reason, duplicate };
  return freezeOutcome({
    ...raw,
    ok,
    code,
    reason,
    duplicate,
    status,
    message: outcomeSummary(kind, raw, info),
    ...extra,
  });
}

function failureOutcome(kind, error) {
  const details = errorDetails(error);
  const code = details.reason ?? details.code ?? MISSIONS_UI_CODES.DOMAIN_THREW;
  return freezeOutcome({
    ok: false,
    code,
    reason: code,
    duplicate: false,
    status: 'REJECTED',
    message: `${code} — ${details.message}`,
    kind,
  });
}

function requireMethods(domain, name, requiredRead, requiredActions = []) {
  if (!domain || typeof domain !== 'object') throw new TypeError(`${name} domain is required`);
  for (const method of [requiredRead, ...requiredActions]) {
    if (typeof domain[method] !== 'function') {
      throw new TypeError(`${name} domain must expose ${method}()`);
    }
  }
}

/**
 * Compose the read-only missions UI service over real domain instances. The
 * service counts reads/intents, exposes the combined projection and forwards
 * each action to the corresponding real domain method, returning normalized
 * outcomes containing the real closed result/refusal/duplicate codes. It owns
 * no ledger, store, timer or simulation loop and never mutates state on read.
 */
export function createMissionsUiService(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createMissionsUiService requires an options object');
  const { campaign, tutorial, daily, progress, director } = options;
  requireMethods(campaign, 'campaign', 'readModel', ['start', 'replay']);
  requireMethods(tutorial, 'tutorial', 'readModel', ['start', 'pause', 'resume', 'retry', 'skipStep', 'skipTutorial']);
  requireMethods(daily, 'daily', 'readModel', ['creditRewards']);
  requireMethods(progress, 'progress', 'readModel');
  requireMethods(director, 'challenge director', 'panelView', ['acceptOffer', 'declineOffer', 'restart', 'setOffersEnabled', 'requestOffer']);
  const getTick = typeof options.getTick === 'function' ? options.getTick : () => 0;
  const getWorld = typeof options.getWorld === 'function'
    ? options.getWorld
    : (options.world !== undefined ? () => options.world : () => undefined);
  const counters = {
    reads: 0,
    intents: 0,
    refusals: 0,
    duplicates: 0,
  };
  let lastOutcome = null;

  function resolveTick() {
    const value = getTick();
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  function resolveWorld() {
    try {
      return getWorld();
    } catch {
      return undefined;
    }
  }

  function recordOutcome(outcome) {
    counters.intents += 1;
    if (!outcome.ok) counters.refusals += 1;
    if (outcome.duplicate === true) counters.duplicates += 1;
    lastOutcome = outcome;
    return outcome;
  }

  function invoke(kind, call) {
    try {
      return recordOutcome(normalizeActionOutcome(kind, call()));
    } catch (error) {
      return recordOutcome(failureOutcome(kind, error));
    }
  }

  function read() {
    counters.reads += 1;
    return buildMissionsProjection({
      campaign,
      tutorial,
      daily,
      progress,
      director,
      tick: resolveTick(),
    });
  }

  function campaignStart(payload) {
    const missionId = isPlainObject(payload) ? payload.missionId : undefined;
    return invoke('campaignStart', () => campaign.start({ missionId }));
  }

  function campaignReplay(payload) {
    const missionId = isPlainObject(payload) ? payload.missionId : undefined;
    return invoke('campaignReplay', () => campaign.replay({ missionId }));
  }

  function tutorialAction(kind, method) {
    return invoke(kind, () => tutorial[method]({}));
  }

  function dailyClaim() {
    counters.intents += 1;
    let rawResults;
    try {
      rawResults = daily.creditRewards(progress);
    } catch (error) {
      const outcome = failureOutcome('dailyClaim', error);
      if (!outcome.ok) counters.refusals += 1;
      lastOutcome = outcome;
      return outcome;
    }
    if (!Array.isArray(rawResults)) {
      const outcome = normalizeActionOutcome('dailyClaim', rawResults);
      if (!outcome.ok) counters.refusals += 1;
      lastOutcome = outcome;
      return outcome;
    }
    if (rawResults.length === 0) {
      const outcome = freezeOutcome({
        ok: true,
        code: MISSIONS_UI_CODES.NO_REWARDS_GRANTED,
        reason: null,
        duplicate: false,
        status: MISSIONS_UI_CODES.NO_REWARDS_GRANTED,
        results: Object.freeze([]),
        credited: false,
        creditedMicroXp: 0,
        message: `${MISSIONS_UI_CODES.NO_REWARDS_GRANTED} — no daily reward rows are granted to credit.`,
      });
      lastOutcome = outcome;
      return outcome;
    }
    const allOk = rawResults.every((result) => result && result.ok !== false);
    const anyCredited = rawResults.some((result) => result && (result.status === 'CREDITED' || result.credited === true));
    const duplicate = rawResults.every((result) => result && (result.duplicate === true || result.status === 'DUPLICATE'));
    const firstRefusal = rawResults.find((result) => result && result.ok === false) ?? null;
    const reason = duplicate
      ? MISSIONS_UI_CODES.DUPLICATE
      : (firstRefusal ? (firstRefusal.reason ?? firstRefusal.code ?? MISSIONS_UI_CODES.REFUSED) : null);
    const code = duplicate
      ? MISSIONS_UI_CODES.DUPLICATE
      : (anyCredited ? MISSIONS_UI_CODES.CREDITED : (reason ?? MISSIONS_UI_CODES.REFUSED));
    const parts = rawResults.map((result) => {
      const status = result.status ?? (result.ok === false ? 'REFUSED' : 'OK');
      const suffix = result.reason && result.reason !== status ? ` [${result.reason}]` : '';
      return `${status}${suffix} creditedMicroXp=${result.creditedMicroXp ?? 0}`;
    });
    const outcome = freezeOutcome({
      ok: allOk,
      code,
      reason,
      duplicate,
      status: code,
      results: rawResults,
      credited: anyCredited && !duplicate,
      message: `${code}${reason && reason !== code ? ` [${reason}]` : ''} — ${parts.join('; ')}`,
    });
    if (!outcome.ok) counters.refusals += 1;
    if (outcome.duplicate) counters.duplicates += 1;
    lastOutcome = outcome;
    return outcome;
  }

  function challengeAccept(payload) {
    const payloadValue = isPlainObject(payload) ? payload : {};
    const options = {};
    if (typeof payloadValue.offerId === 'string' && payloadValue.offerId.length > 0) {
      options.offerId = payloadValue.offerId;
    }
    return invoke('challengeAccept', () => director.acceptOffer(resolveWorld(), options));
  }

  function challengeDecline(payload) {
    const payloadValue = isPlainObject(payload) ? payload : {};
    const options = {};
    if (typeof payloadValue.offerId === 'string' && payloadValue.offerId.length > 0) {
      options.offerId = payloadValue.offerId;
    }
    return invoke('challengeDecline', () => director.declineOffer(options));
  }

  function challengeRetry() {
    const world = resolveWorld();
    const retryOptions = world === undefined ? {} : { world };
    return invoke('challengeRetry', () => challengeFastRetry(director, retryOptions));
  }

  function challengeRequestOffer() {
    return invoke('challengeRequestOffer', () => director.requestOffer(resolveWorld(), {}));
  }

  function challengeSetOffersEnabled(payload) {
    const enabled = isPlainObject(payload) ? payload.enabled : undefined;
    return invoke('challengeSetOffersEnabled', () => director.setOffersEnabled(enabled));
  }

  function challengeContinueDriving() {
    return recordOutcome(freezeOutcome({
      ok: true,
      code: MISSIONS_UI_CODES.CONTINUE_DRIVING,
      reason: null,
      duplicate: false,
      status: MISSIONS_UI_CODES.CONTINUE_DRIVING,
      message: `${MISSIONS_UI_CODES.CONTINUE_DRIVING} — dialog closed; driving continues.`,
    }));
  }

  const service = {
    read,
    stats() {
      return freezeOutcome({ ...counters, lastOutcome });
    },
    world: resolveWorld,
    campaignStart,
    campaignReplay,
    tutorialStart: () => tutorialAction('tutorialStart', 'start'),
    tutorialPause: () => tutorialAction('tutorialPause', 'pause'),
    tutorialResume: () => tutorialAction('tutorialResume', 'resume'),
    tutorialRetry: () => tutorialAction('tutorialRetry', 'retry'),
    tutorialSkipStep: () => tutorialAction('tutorialSkipStep', 'skipStep'),
    tutorialSkipTutorial: () => tutorialAction('tutorialSkipTutorial', 'skipTutorial'),
    dailyClaim,
    challengeAccept,
    challengeDecline,
    challengeRetry,
    challengeRequestOffer,
    challengeSetOffersEnabled,
    challengeContinueDriving,
  };
  return Object.freeze(service);
}

/* -------------------------------------------------------------------------- */
/* Accessible missions dialog (shared panel host)                             */
/* -------------------------------------------------------------------------- */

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

function appendAll(parent, ...children) {
  for (const child of children) {
    if (child) parent.appendChild(child);
  }
  return parent;
}

function sectionNode(doc, key, title, id) {
  const section = createNode(doc, 'section', {
    id,
    className: 'missions-section',
    attrs: {
      'data-missions-section': key,
      'aria-labelledby': `${id}-title`,
    },
  });
  const heading = createNode(doc, 'h3', {
    id: `${id}-title`,
    className: 'settings-section-title missions-section-title',
    text: title,
  });
  section.appendChild(heading);
  return section;
}

function renderProgressBar(doc, label, now, max, attrs = {}) {
  const safeNow = typeof now === 'number' && Number.isFinite(now) ? now : 0;
  const safeMax = typeof max === 'number' && Number.isFinite(max) ? max : 0;
  const bar = createNode(doc, 'div', {
    className: 'missions-progress',
    attrs: {
      role: 'progressbar',
      'aria-valuemin': '0',
      'aria-valuemax': String(safeMax),
      'aria-valuenow': String(safeNow),
      'aria-label': label,
      ...attrs,
    },
  });
  bar.appendChild(createNode(doc, 'span', {
    className: 'missions-progress-text',
    text: `${label}: ${safeNow} / ${safeMax}`,
  }));
  return bar;
}

function describeReward(reward) {
  if (!reward) return 'none';
  const amount = typeof reward.amountMicroXp === 'number'
    ? `${formatXpMicro(reward.amountMicroXp)} (${reward.amountMicroXp} micro-XP)`
    : 'no amount';
  const id = reward.rewardId ?? reward.rewardIdentity ?? 'no-id';
  const status = reward.status ? ` status ${reward.status}` : '';
  const type = reward.type ?? reward.kind ?? 'unknown-type';
  return `${id} ${type} ${amount}${status}`;
}

function describeObjective(objective) {
  if (!isPlainObject(objective)) return String(objective);
  const parts = [];
  if (objective.objectiveId) parts.push(objective.objectiveId);
  if (objective.type) parts.push(objective.type);
  if (objective.target !== undefined && objective.target !== null) parts.push(`target ${objective.target}`);
  if (objective.threshold !== undefined && objective.threshold !== null) parts.push(`threshold ${objective.threshold}`);
  if (objective.mode) parts.push(`mode ${objective.mode}`);
  if (objective.learningEligible !== undefined && objective.learningEligible !== null) {
    parts.push(`learningEligible ${objective.learningEligible}`);
  }
  if (Array.isArray(objective.zones) && objective.zones.length > 0) parts.push(`zones ${objective.zones.join('/')}`);
  return parts.length > 0 ? parts.join(' ') : JSON.stringify(objective);
}

function describeRide(ride) {
  if (!ride) return 'none';
  return [
    `rideId ${ride.rideId ?? 'none'}`,
    `vehicleId ${ride.vehicleId ?? 'none'}`,
    `pickupTick ${ride.pickupTick ?? 'none'}`,
    `dropoffTick ${ride.dropoffTick ?? 'none'}`,
    `durationTicks ${ride.durationTicks ?? 'none'}`,
    `mode ${ride.mode ?? 'none'}`,
    `clean ${ride.clean ?? 'none'}`,
    `zoneId ${ride.zoneId ?? 'none'}`,
  ].join(' · ');
}

function describeAttempt(doc, attempt, id) {
  if (!attempt) return null;
  const container = createNode(doc, 'div', {
    id,
    className: 'missions-card missions-attempt',
    attrs: {
      'data-offer-id': attempt.offerId ?? '',
      'data-instance-id': attempt.instanceId ?? '',
      'data-attempt-id': attempt.instanceId ?? attempt.offerId ?? '',
      'data-template-id': attempt.templateId ?? '',
      'data-template-version': attempt.templateVersion ?? '',
      'data-state': attempt.state ?? '',
      'data-session-kind': attempt.sessionKind ?? '',
    },
  });
  const lines = [
    `Ids: offer ${attempt.offerId ?? 'none'} · instance ${attempt.instanceId ?? 'none'} · dispatchSuspended ${attempt.dispatchSuspended === true} · rideCancelled ${attempt.rideCancelled === true} · assignmentChanged ${attempt.assignmentChanged === true} · passengerMoved ${attempt.passengerMoved === true}`,
    `Title: ${attempt.title ?? 'unknown'} · Premise: ${attempt.premise ?? 'unknown'}`,
    `Template: ${attempt.templateId ?? 'unknown'} v${attempt.templateVersion ?? '?'} · family ${attempt.family ?? 'unknown'} · objective ${attempt.objectiveKind ?? 'unknown'} (${attempt.objectiveSignature ?? 'unknown'})`,
    `State: ${attempt.state ?? 'unknown'} · origin ${attempt.origin ?? 'unknown'} · attempt ${attempt.attempt ?? '?'} · offerIndex ${attempt.offerIndex ?? '?'} · seed ${attempt.seed ?? '?'}`,
    `Session: ${attempt.sessionId ?? 'none'} (${attempt.sessionKind ?? 'none'}) · worldEpoch ${attempt.worldEpoch ?? 'none'} · taxi ${attempt.taxiId ?? 'none'} · rideRequestId ${attempt.rideRequestId ?? 'none'} · pickupZone ${attempt.pickupZoneId ?? 'none'} · dropoffZone ${attempt.dropoffZoneId ?? 'none'}`,
    `Objective target: ${attempt.target ?? 'none'} ${attempt.targetUnit ?? ''} · incident budget ${attempt.incidentBudget ?? 'none'} · zones ${Array.isArray(attempt.zones) && attempt.zones.length ? attempt.zones.map((zone) => zone.zoneId ?? JSON.stringify(zone)).join(', ') : 'none'} · thresholds ${attempt.thresholds ? JSON.stringify(attempt.thresholds) : 'none'}`,
    `Deadline tick: ${attempt.deadlineTick ?? 'none'} · remaining ticks ${attempt.remainingTicks ?? 'none'} · offeredAtTick ${attempt.offeredAtTick ?? 'none'} · expiresAtTick ${attempt.expiresAtTick ?? 'none'} · acceptedAtTick ${attempt.acceptedAtTick ?? 'none'} · activatedAtTick ${attempt.activatedAtTick ?? 'none'} · completedAtTick ${attempt.completedAtTick ?? 'none'} · terminal reason ${attempt.terminalReason ?? 'none'}`,
    `Reward preview: ${attempt.rewardPreview ? `${attempt.rewardPreview.family ?? 'unknown'} family, ${formatXpMicro(attempt.rewardPreview.xpMicro)} (${attempt.rewardPreview.xpMicro} micro-XP), xpEligible ${attempt.rewardPreview.xpEligible}, keyRule ${attempt.rewardPreview.keyRule ?? 'none'}, familyDayKey ${attempt.rewardPreview.familyDayKey}` : 'none'}`,
  ];
  for (const line of lines) {
    container.appendChild(createNode(doc, 'p', { className: 'missions-line', text: line }));
  }
  if (attempt.verdict) {
    const verdict = attempt.verdict;
    container.appendChild(createNode(doc, 'p', {
      className: 'missions-line',
      text: `Verdict: status ${verdict.status ?? 'none'} · reason ${verdict.reason ?? 'none'} · progress ${verdict.progress ?? 'none'} · measured ${verdict.measuredValue ?? 'none'} · fingerprint ${verdict.fingerprint ?? 'none'} · xpEligible ${verdict.xpEligible ?? 'none'}`,
    }));
  }
  if (attempt.recordOutcome) {
    container.appendChild(createNode(doc, 'p', {
      className: 'missions-line',
      text: `Record outcome: comparison ${attempt.recordOutcome.comparison ?? 'none'} · outcome ${attempt.recordOutcome.outcome ?? 'none'} · updated ${attempt.recordOutcome.updated ?? 'none'} · improved ${attempt.recordOutcome.improved ?? 'none'} · reason ${attempt.recordOutcome.reason ?? 'none'} · recordKey ${attempt.recordOutcome.recordKey ?? 'none'}`,
    }));
  }
  if (attempt.reward) {
    container.appendChild(createNode(doc, 'p', {
      className: 'missions-line',
      text: `Reward: ${describeReward(attempt.reward)} · granted ${attempt.rewardGranted === true} · key ${attempt.rewardKey ?? attempt.reward.rewardKey ?? 'none'} · creditedXp ${attempt.reward.creditedXp ?? 'none'} · xpDelta ${attempt.reward.xpDelta ?? 'none'} · duplicate ${attempt.reward.duplicate === true} · progressReason ${attempt.reward.progressReason ?? 'none'}`,
    }));
  }
  if (attempt.xpStatement) {
    container.appendChild(createNode(doc, 'p', {
      className: 'missions-line',
      text: `XP statement: ${attempt.xpStatement}`,
    }));
  }
  if (attempt.reaction) {
    const reaction = attempt.reaction;
    const text = `Reaction: tone ${reaction.tone ?? 'none'} · effect ${reaction.effect ?? 'none'} · xpDelta ${reaction.xpDelta ?? 'none'} · key ${reaction.key ?? 'none'} · ${reaction.text ?? ''}`;
    container.appendChild(createNode(doc, 'p', {
      className: 'missions-line',
      attrs: {
        'data-reaction-key': reaction.key ?? '',
        'data-reaction-tone': reaction.tone ?? '',
        'data-reaction-xp-delta': String(reaction.xpDelta ?? ''),
        'data-reaction-penalty': reaction.penalty ?? '',
      },
      text,
    }));
  }
  return container;
}

/**
 * Mount the single missions/progress dialog on the shared accessible panel
 * host. Sections cover campaign + tutorial, daily missions, progress/XP and
 * challenges. Every action button sends an intent through the panel host to
 * the injected service and displays the real returned code/refusal/duplicate
 * in the dialog status region; no global listeners are installed.
 */
export function createMissionsPanel(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createMissionsPanel requires { host, service }');
  const { host, service } = options;
  if (!host || typeof host.createPanel !== 'function') {
    throw new TypeError('createMissionsPanel requires a panel host (createPanel)');
  }
  const requiredServiceMethods = [
    'read', 'stats', 'campaignStart', 'campaignReplay', 'tutorialStart', 'tutorialPause',
    'tutorialResume', 'tutorialRetry', 'tutorialSkipStep', 'tutorialSkipTutorial', 'dailyClaim',
    'challengeAccept', 'challengeDecline', 'challengeRetry', 'challengeRequestOffer',
    'challengeSetOffersEnabled', 'challengeContinueDriving',
  ];
  if (!service || requiredServiceMethods.some((name) => typeof service[name] !== 'function')) {
    throw new TypeError('createMissionsPanel requires the missions UI service');
  }
  let panel = null;

  function refreshAfterOutcome(focusId) {
    if (!panel || !panel.isOpen) return null;
    const lastTick = panel.stats().lastOutcome && Number.isInteger(panel.stats().lastOutcome.tick)
      ? panel.stats().lastOutcome.tick
      : 0;
    const outcome = panel.refresh(lastTick + MISSIONS_UI_REFRESH_TICKS);
    if (outcome && (outcome.code === 'REFRESHED' || outcome.code === 'SKIPPED_UNCHANGED')) {
      const doc = panel.dialog.ownerDocument || null;
      if (focusId && doc) {
        const replacement = doc.getElementById(focusId);
        if (replacement && !replacement.disabled && typeof replacement.focus === 'function') {
          replacement.focus();
        } else if (panel.closeButton && typeof panel.closeButton.focus === 'function') {
          panel.closeButton.focus();
        }
      }
    }
    return outcome;
  }

  function finishIntent(name, outcome, focusId) {
    if (outcome && outcome.ok === true) {
      if (name === 'challengeContinueDriving') {
        if (panel && panel.isOpen) panel.close(PANEL_CLOSE_REASONS.CLOSE_BUTTON);
      } else {
        refreshAfterOutcome(focusId);
      }
    }
    return outcome;
  }

  function sendIntentWithRefresh(name, payload, sourceButton) {
    const focusId = sourceButton && sourceButton.id ? sourceButton.id : null;
    const outcome = panel.sendIntent(name, payload);
    if (outcome && typeof outcome.then === 'function') {
      return outcome.then((resolved) => finishIntent(name, resolved, focusId));
    }
    return finishIntent(name, outcome, focusId);
  }

  function render(projection, ui) {
    const doc = ui.doc;
    ui.clear();
    if (!projection || projection.ok !== true) {
      ui.setStatus(`${MISSIONS_UI_CODES.READ_MODEL_UNAVAILABLE} — projection unavailable`);
      return;
    }

    /* ---- Campaign ---- */
    const campaignSection = sectionNode(doc, 'campaign', MISSIONS_PANEL_LABELS.CAMPAIGN, 'missions-section-campaign');
    const campaign = projection.campaign;
    if (!campaign || campaign.ok !== true) {
      campaignSection.appendChild(createNode(doc, 'p', { className: 'missions-empty', text: 'Campaign read model unavailable.' }));
    } else {
      const cs = campaign.summary;
      const campaignSummaryNode = createNode(doc, 'div', {
        id: 'missions-campaign-summary',
        className: 'missions-summary',
        attrs: {
          'data-definition-version': cs.definitionVersion ?? '',
          'data-completed-stages': cs.completedStages ?? '',
          'data-stage-count': cs.stageCount ?? '',
          'data-current-stage': cs.currentStage ?? '',
          'data-catalog-digest': cs.catalogDigest ?? '',
          'data-tick': cs.tick ?? '',
          'data-campaign-complete': cs.campaignComplete ? 'true' : 'false',
        },
      });
      appendAll(campaignSummaryNode,
        createNode(doc, 'p', {
          className: 'missions-line',
          text: `Namespace ${cs.namespace ?? 'none'} · definition version ${cs.definitionVersion ?? 'none'} · stages ${cs.completedStages ?? 'none'} / ${cs.stageCount ?? 'none'} completed · current stage ${cs.currentStage ?? 'none'} · complete ${cs.campaignComplete} · tick ${cs.tick ?? 'none'} · tickHz ${cs.tickHz ?? 'none'} · catalog ${cs.catalogDigest ?? 'none'}`,
        }),
        createNode(doc, 'p', {
          className: 'missions-line',
          text: `Rewards granted ${cs.rewardsGranted ?? 'none'} · capabilities ${formatList(cs.capabilities)} · journal operations ${cs.journalOperations ?? 'none'} / ${cs.journalLimit ?? 'none'}`,
        }),
        createNode(doc, 'p', {
          className: 'missions-hint',
          text: 'Read-only projection. Start/replay buttons send intents to the real campaign controller; the panel never starts or settles a stage on its own.',
        }));
      campaignSection.appendChild(campaignSummaryNode);
      const stageList = createNode(doc, 'div', { id: 'missions-campaign-stages', className: 'missions-list' });
      const allStages = campaign.comfort ? [...campaign.stages, campaign.comfort] : campaign.stages;
      for (const stage of allStages) {
        const card = createNode(doc, 'div', {
          id: `missions-stage-${stage.missionId}`,
          className: 'missions-card',
          attrs: {
            'data-mission-id': stage.missionId ?? '',
            'data-stage': stage.stage ?? '',
            'data-comfort': stage.comfort ? 'true' : 'false',
            'data-state': stage.state ?? '',
            'data-attempt-state': stage.lastAttemptStatus ?? stage.trackerState ?? '',
            'data-failure': stage.failureReason ?? '',
            'data-replay': stage.lastAttemptReplay ? 'true' : 'false',
            'data-definition-version': stage.definitionVersion ?? '',
            'data-unlocked': stage.unlocked ? 'true' : 'false',
            'data-completed': stage.completed ? 'true' : 'false',
            'data-attempts': stage.attempts ?? '',
            'data-attempt': stage.attempt ?? '',
            'data-next-attempt': stage.nextAttempt ?? '',
            'data-failure-reason': stage.failureReason ?? '',
            'data-settlement-status': stage.settlement ? stage.settlement.status ?? '' : '',
            'data-settlement-reason': stage.settlement ? stage.settlement.reason ?? '' : '',
          },
        });
        card.appendChild(createNode(doc, 'p', {
          className: 'missions-line missions-card-title',
          text: `${stage.comfort ? 'Standalone comfort mission' : `Stage ${stage.stage}`}: ${stage.missionId} · ${stage.titleKey ?? ''} · definition version ${stage.definitionVersion ?? 'none'}`,
        }));
        card.appendChild(createNode(doc, 'p', {
          className: 'missions-line',
          text: `Description key: ${stage.descriptionKey ?? 'none'} · namespace ${stage.namespace ?? 'none'}`,
        }));
        card.appendChild(createNode(doc, 'p', {
          className: 'missions-line',
          text: `State: ${stage.state ?? 'none'} · unlocked ${stage.unlocked} · completed ${stage.completed} · completedTick ${stage.completedTick ?? 'none'} · missing prerequisites ${formatList(stage.missingPrerequisites)} · prerequisites ${formatList(stage.prerequisites)}`,
        }));
        card.appendChild(createNode(doc, 'p', {
          className: 'missions-line',
          text: `Applied definition version: ${stage.definitionVersion ?? 'none'} · attempt ${stage.attempt} of ${stage.maxAttempts ?? 'none'} · attempts ${stage.attempts} · next attempt ${stage.nextAttempt ?? 'none'} · replay ${stage.lastAttemptReplay ? 'yes' : 'no'} · last attempt status ${stage.lastAttemptStatus ?? 'none'} · instance ${stage.instanceId ?? 'none'}`,
        }));
        card.appendChild(createNode(doc, 'p', {
          className: 'missions-line',
          text: `Objectives: ${stage.objectives.length > 0 ? stage.objectives.map(describeObjective).join(' | ') : 'none'}`,
        }));
        card.appendChild(createNode(doc, 'p', {
          className: 'missions-line',
          text: `Rewards (authored): ${stage.rewards.length > 0 ? stage.rewards.map(describeReward).join(' | ') : 'none'} · rewards granted: ${formatList(stage.rewardsGranted)}`,
        }));
        card.appendChild(createNode(doc, 'p', {
          className: 'missions-line',
          text: `Window ticks: ${stage.windowTicks ?? 'none'} · incident budget ${stage.incidentBudget ?? 'none'} · replay policy ${stage.replay ? `profileSource ${stage.replay.profileSource ?? 'none'} snapshotId ${stage.replay.snapshotId ?? 'none'} scenarioId ${stage.replay.scenarioId ?? 'none'}` : 'none'}`,
        }));
        card.appendChild(createNode(doc, 'p', {
          className: 'missions-line',
          text: `Started tick ${stage.startedTick ?? 'none'} · deadline tick ${stage.deadlineTick ?? 'none'} · closed tick ${stage.closedTick ?? 'none'} · failure ${stage.failureReason ?? 'none'} · gate ${stage.gate ? `${stage.gate.kind ?? 'none'} (${stage.gate.schema ?? 'none'}) satisfied ${stage.gate.satisfied} reason ${stage.gate.reason ?? 'none'} evidence selections ${stage.gate.evidenceCounts?.selections ?? 'none'} dropoffs ${stage.gate.evidenceCounts?.dropoffs ?? 'none'} activations ${stage.gate.evidenceCounts?.activations ?? 'none'} inspections ${stage.gate.evidenceCounts?.inspections ?? 'none'}` : 'none'}`,
        }));
        if (stage.settlement) {
          const settlement = stage.settlement;
          const xpCredits = Array.isArray(settlement.xpCredits)
            ? settlement.xpCredits.map((credit) => `${credit.status ?? 'none'}${credit.reason ? `[${credit.reason}]` : ''} ${credit.creditedMicroXp ?? 0} micro-XP`).join('; ')
            : 'none';
          card.appendChild(createNode(doc, 'p', {
            className: 'missions-line',
            attrs: {
              'data-settlement-status': settlement.status ?? '',
              'data-settlement-reason': settlement.reason ?? '',
            },
            text: `Settlement: ${settlement.status ?? 'none'}${settlement.reason ? ` [${settlement.reason}]` : ''} · settledTick ${settlement.settledTick ?? 'none'} · granted rewards ${formatList(settlement.grantedRewardIds)} · skipped rewards ${formatList(settlement.skippedRewardIds)} · XP credits ${xpCredits}`,
          }));
        }
        if (stage.settlementError) {
          card.appendChild(createNode(doc, 'p', {
            className: 'missions-line',
            text: `Settlement error: ${stage.settlementError.reason ?? 'none'} field ${stage.settlementError.field ?? 'none'} tick ${stage.settlementError.tick ?? 'none'}`,
          }));
        }
        if (stage.gate && stage.gate.evaluationGate) {
          card.appendChild(createNode(doc, 'p', {
            className: 'missions-line',
            text: `Gate evaluation: ${stage.gate.evaluationGate} at tick ${stage.gate.evaluationRecordedTick ?? 'none'} · last evaluation ${stage.gate.lastEvaluationGate ?? 'none'} reason ${stage.gate.lastEvaluationReason ?? 'none'}`,
          }));
        }
        const controls = createNode(doc, 'div', { className: 'missions-controls' });
        const startButton = ui.button('Start stage', {
          id: `missions-campaign-start-${stage.missionId}`,
          className: 'settings-button missions-action',
          attributes: {
            'data-intent': 'campaignStart',
            'data-mission-id': stage.missionId ?? '',
            'aria-label': `Start stage ${stage.missionId}`,
          },
          onClick: () => sendIntentWithRefresh('campaignStart', { missionId: stage.missionId }, startButton),
        });
        const replayButton = ui.button('Replay stage', {
          id: `missions-campaign-replay-${stage.missionId}`,
          className: 'settings-button missions-action',
          attributes: {
            'data-intent': 'campaignReplay',
            'data-mission-id': stage.missionId ?? '',
            'aria-label': `Replay stage ${stage.missionId}`,
          },
          onClick: () => sendIntentWithRefresh('campaignReplay', { missionId: stage.missionId }, replayButton),
        });
        controls.appendChild(startButton);
        controls.appendChild(replayButton);
        card.appendChild(controls);
        stageList.appendChild(card);
      }
      campaignSection.appendChild(stageList);
    }
    ui.add(campaignSection);

    /* ---- Tutorial ---- */
    const tutorialSection = sectionNode(doc, 'tutorial', MISSIONS_PANEL_LABELS.TUTORIAL, 'missions-section-tutorial');
    const tutorial = projection.tutorial;
    if (!tutorial || tutorial.ok !== true) {
      tutorialSection.appendChild(createNode(doc, 'p', { className: 'missions-empty', text: 'Tutorial read model unavailable.' }));
    } else {
      const ts = tutorial.summary;
      const tutorialSummaryNode = createNode(doc, 'div', {
        id: 'missions-tutorial-summary',
        className: 'missions-summary',
        attrs: {
          'data-state': ts.state ?? '',
          'data-step': ts.currentStep ?? '',
          'data-attempt': ts.attempt ?? '',
          'data-completed-by': ts.completedBy ?? '',
          'data-refused-learning': ts.refusedLearning ?? '',
          'data-started': ts.started ? 'true' : 'false',
          'data-completed': ts.completed ? 'true' : 'false',
        },
      });
      appendAll(tutorialSummaryNode,
        createNode(doc, 'p', {
          className: 'missions-line',
          text: `Tutorial ${ts.tutorialId ?? 'none'} (${ts.namespace ?? 'none'}) · started ${ts.started} · state ${ts.state ?? 'none'} · current step ${ts.currentStep ?? 'none'} · step ${(ts.stepIndex ?? 0) + 1} / ${ts.stepCount ?? 0} · completion ${ts.completedBy ?? 'none'}`,
        }),
        createNode(doc, 'p', {
          className: 'missions-line',
          text: `Instance ${ts.instanceId ?? 'none'} · attempt ${ts.attempt} · attemptsStarted ${ts.attemptsStarted} / ${ts.maxAttempts ?? 'none'} · refusedLearning ${ts.refusedLearning} · evidence-only profile activations ${formatList(ts.evidenceOnlyProfileActivations)}`,
        }),
        createNode(doc, 'p', {
          className: 'missions-line',
          text: `Selected taxi ${ts.selectedTaxiId ?? 'none'} (${ts.selectedTaxiKind ?? 'none'}) · active ride ${ts.activeRide ? describeRide(ts.activeRide) : 'none'} · completed ride ${ts.completedRide ? describeRide(ts.completedRide) : 'none'}`,
        }),
        createNode(doc, 'p', {
          className: 'missions-line',
          text: `Started tick ${ts.startedTick ?? 'none'} · completed tick ${ts.completedTick ?? 'none'} · tick ${ts.tick ?? 'none'} · structural profileWrites ${ts.profileWrites} learningJobs ${ts.learningJobs} xpWrites ${ts.xpWrites}`,
        }));
      tutorialSection.appendChild(tutorialSummaryNode);
      const stepsList = createNode(doc, 'div', { id: 'missions-tutorial-steps', className: 'missions-list' });
      for (const step of tutorial.steps) {
        stepsList.appendChild(createNode(doc, 'p', {
          id: `missions-tutorial-step-${step.stepId}`,
          className: 'missions-line missions-step',
          attrs: {
            'data-step-id': step.stepId ?? '',
            'data-status': step.status ?? '',
            'data-evidence-count': step.evidenceIds.length,
          },
          text: `Step ${step.stepId ?? 'unknown'}: ${step.status ?? 'none'} · evidence ${formatList(step.evidenceIds)}`,
        }));
      }
      tutorialSection.appendChild(stepsList);
      const tutorialControls = createNode(doc, 'div', { className: 'missions-controls' });
      const tutorialButtons = [
        ['missions-tutorial-start', 'Start tutorial', 'tutorialStart', 'tutorialStart'],
        ['missions-tutorial-pause', 'Pause', 'tutorialPause', 'tutorialPause'],
        ['missions-tutorial-resume', 'Resume', 'tutorialResume', 'tutorialResume'],
        ['missions-tutorial-retry', 'Retry', 'tutorialRetry', 'tutorialRetry'],
        ['missions-tutorial-skip-step', 'Skip step', 'tutorialSkipStep', 'tutorialSkipStep'],
        ['missions-tutorial-skip-tutorial', 'Skip tutorial', 'tutorialSkipTutorial', 'tutorialSkipTutorial'],
      ];
      for (const [id, label, intentName, dataIntent] of tutorialButtons) {
        const button = ui.button(label, {
          id,
          className: 'settings-button missions-action',
          attributes: { 'data-intent': dataIntent },
          onClick: () => sendIntentWithRefresh(intentName, {}, button),
        });
        tutorialControls.appendChild(button);
      }
      tutorialSection.appendChild(tutorialControls);
    }
    ui.add(tutorialSection);

    /* ---- Daily ---- */
    const dailySection = sectionNode(doc, 'daily', MISSIONS_PANEL_LABELS.DAILY, 'missions-section-daily');
    renderDailyInto(doc, dailySection, projection.daily, { idPrefix: 'missions-daily', compact: false });
    if (projection.daily && projection.daily.ok === true) {
      const claimButton = ui.button('Claim daily XP', {
        id: 'missions-daily-claim',
        className: 'settings-button missions-action',
        attributes: { 'data-intent': 'dailyClaim' },
        onClick: () => sendIntentWithRefresh('dailyClaim', {}, claimButton),
      });
      dailySection.appendChild(claimButton);
    }
    ui.add(dailySection);

    /* ---- Progress & XP ---- */
    const progressSection = sectionNode(doc, 'progress', MISSIONS_PANEL_LABELS.PROGRESS, 'missions-section-progress');
    const progress = projection.progress;
    if (!progress || progress.ok !== true) {
      progressSection.appendChild(createNode(doc, 'p', { className: 'missions-empty', text: 'Progress read model unavailable.' }));
    } else {
      const ps = progress.summary;
      const levelProgress = ps.levelProgress;
      const progressSummaryNode = createNode(doc, 'div', {
        id: 'missions-progress-summary',
        className: 'missions-summary',
        attrs: {
          'data-player-id': ps.playerId ?? '',
          'data-level': ps.level ?? '',
          'data-balance-micro-xp': ps.balanceMicroXp ?? '',
          'data-active-play-ms': ps.activePlayMs ?? '',
          'data-debits': ps.debits ?? '',
          'data-negative-credits': ps.negativeCredits === true ? 'true' : 'false',
          'data-balance-is-sum-of-entries': ps.balanceIsSumOfEntries ? 'true' : 'false',
          'data-history-count': ps.entryCount ?? '',
          'data-history-limit': ps.historyLimit ?? MISSIONS_PANEL_MAX_PROGRESS_HISTORY,
        },
      });
      appendAll(progressSummaryNode,
        createNode(doc, 'p', {
          className: 'missions-line',
          text: `Player ${ps.playerId ?? 'none'} · level ${ps.level ?? 'none'} · balance ${formatXpMicro(ps.balanceMicroXp)} (${ps.balanceMicroXp ?? 'none'} micro-XP) · lifetime earned ${formatXpMicro(ps.lifetimeXpEarned)} (${ps.lifetimeXpEarned ?? 'none'} micro-XP) · active time ${ps.activePlaySeconds ?? 'none'} s (${ps.activePlayMs ?? 'none'} ms)`,
        }),
        createNode(doc, 'p', {
          className: 'missions-line',
          text: `XP rule ${ps.xpRuleVersion ?? 'none'} · level table ${ps.levelTableVersion ?? 'none'} · debits ${ps.debits ?? 'none'} · negativeCredits ${ps.negativeCredits} · balanceIsSumOfEntries ${ps.balanceIsSumOfEntries} · profileWrites ${ps.profileWrites ?? 'none'} · entries ${ps.entryCount ?? 0} (showing newest ${progress.historyEntries.length} of at most ${ps.historyLimit})`,
        }),
        createNode(doc, 'p', {
          className: 'missions-line',
          text: `Active time counters: cursorMs ${ps.activeTime?.cursorMs ?? 'none'} · processedWindows ${ps.activeTime?.processedWindows ?? 'none'} · creditedWindows ${ps.activeTime?.creditedWindows ?? 'none'} · refusedWindows ${ps.activeTime?.refusedWindows ?? 'none'} · duplicateWindows ${ps.activeTime?.duplicateWindows ?? 'none'} · offlineGaps ${ps.activeTime?.offlineGaps ?? 'none'}`,
        }));
      progressSection.appendChild(progressSummaryNode);
      const levelBar = renderProgressBar(
        doc,
        `Level ${levelProgress.level ?? 'none'} progress`,
        levelProgress.progressMicroXp,
        levelProgress.requiredMicroXp,
        {
          id: 'missions-progress-level-bar',
          'data-level': levelProgress.level ?? '',
          'data-progress-micro-xp': levelProgress.progressMicroXp ?? '',
          'data-required-micro-xp': levelProgress.requiredMicroXp ?? '',
        },
      );
      levelBar.appendChild(createNode(doc, 'p', {
        className: 'missions-line',
        text: `Level progress: balance ${levelProgress.xpBalanceMicroXp ?? 'none'} micro-XP · current threshold ${levelProgress.currentThresholdMicroXp ?? 'none'} micro-XP · next threshold ${levelProgress.nextThresholdMicroXp ?? 'none'} micro-XP · remaining ${formatXpMicro(levelProgress.remainingMicroXp)} (${levelProgress.remainingMicroXp ?? 'none'} micro-XP) · table ${levelProgress.levelTableVersion ?? 'none'}`,
      }));
      progressSection.appendChild(levelBar);
      const historyList = createNode(doc, 'div', { id: 'missions-progress-history', className: 'missions-list' });
      if (progress.historyEntries.length === 0) {
        historyList.appendChild(createNode(doc, 'p', { className: 'missions-empty', text: 'No XP entries yet.' }));
      }
      progress.historyEntries.forEach((entry, index) => {
        const row = createNode(doc, 'div', {
          id: `missions-progress-entry-${index}`,
          className: 'missions-card missions-history-row',
          attrs: {
            'data-entry-id': entry.entryId ?? '',
            'data-cause-type': entry.causeType ?? '',
            'data-cause-id': entry.causeId ?? '',
            'data-amount-micro-xp': entry.amountMicroXp ?? '',
            'data-tick': entry.tick ?? '',
            'data-balance-after-micro-xp': entry.balanceAfterMicroXp ?? '',
          },
        });
        row.appendChild(createNode(doc, 'p', {
          className: 'missions-line',
          text: `History #${index + 1}: ${entry.causeType ?? 'none'} · cause ${entry.causeId ?? 'none'} · +${formatXpMicro(entry.amountMicroXp)} (${entry.amountMicroXp ?? 'none'} micro-XP) · tick ${entry.tick ?? 'none'}${entry.realTimeMs !== null && entry.realTimeMs !== undefined ? ` · realTimeMs ${entry.realTimeMs}` : ''} · balanceAfter ${formatXpMicro(entry.balanceAfterMicroXp)} (${entry.balanceAfterMicroXp ?? 'none'} micro-XP) · rule ${entry.ruleVersion ?? 'none'} · entry ${entry.entryId ?? 'none'}`,
        }));
        historyList.appendChild(row);
      });
      progressSection.appendChild(historyList);
      const progressDaily = createNode(doc, 'div', {
        id: 'missions-progress-daily',
        className: 'missions-subsection',
        attrs: { 'data-missions-subsection': 'daily-objectives' },
      });
      progressDaily.appendChild(createNode(doc, 'h4', {
        className: 'missions-subtitle',
        text: 'Today\'s three daily objectives',
      }));
      progressSection.appendChild(progressDaily);
      // Render the compact daily rows into a child container attached inside
      // the progress daily subsection.
      const progressDailyHost = createNode(doc, 'div', { id: 'missions-progress-daily-content', className: 'missions-list' });
      progressDaily.appendChild(progressDailyHost);
      renderDailyInto(doc, progressDailyHost, projection.daily, { idPrefix: 'missions-progress-daily', compact: true });
    }
    ui.add(progressSection);

    /* ---- Challenges ---- */
    const challengesSection = sectionNode(doc, 'challenges', MISSIONS_PANEL_LABELS.CHALLENGES, 'missions-section-challenges');
    const challenges = projection.challenges;
    if (!challenges || challenges.ok !== true) {
      challengesSection.appendChild(createNode(doc, 'p', { className: 'missions-empty', text: 'Challenge director read model unavailable.' }));
    } else {
      const chs = challenges.summary;
      const challengesSummaryNode = createNode(doc, 'div', {
        id: 'missions-challenges-summary',
        className: 'missions-summary',
        attrs: {
          'data-offers-enabled': chs.offersEnabled ? 'true' : 'false',
          'data-offer-due': chs.offerDue ? 'true' : 'false',
          'data-simulated-tick': chs.simulatedTick ?? '',
          'data-host-tick': chs.hostTick ?? '',
          'data-cooldown-remaining-ticks': chs.cooldownRemainingTicks ?? '',
          'data-records-count': challenges.records.length,
          'data-template-count': challenges.templates.length,
          'data-template-families': challenges.families.join(','),
          'data-active-offer-id': challenges.activeOffer ? challenges.activeOffer.offerId ?? '' : '',
          'data-active-instance-id': challenges.activeInstance ? challenges.activeInstance.instanceId ?? '' : '',
        },
      });
      appendAll(challengesSummaryNode,
        createNode(doc, 'p', {
          className: 'missions-line',
          text: `Director ${chs.directorId ?? 'none'} · player ${chs.playerId ?? 'none'} · catalog ${chs.catalogId ?? 'none'} (${chs.catalogDigest ?? 'none'}) · seed ${chs.seed ?? 'none'} · hostTick ${chs.hostTick ?? 'none'} · simulatedTick ${chs.simulatedTick ?? 'none'} · offersEnabled ${chs.offersEnabled} · offerDue ${chs.offerDue} · cooldownUntilTick ${chs.cooldownUntilTick ?? 'none'} (${chs.cooldownRemainingTicks ?? 'none'} ticks left)`,
        }),
        createNode(doc, 'p', {
          className: 'missions-line',
          text: `Reward keys ${challenges.rewardKeys.length} (evicted ${chs.rewardKeysEvicted}) · history ${challenges.history.length} entries (${chs.historyCodeUnits} code units, dropped ${chs.historyDropped}) · retained attempts ${challenges.retainedAttempts.length} (dropped ${chs.attemptsDropped}) · records ${challenges.records.length} / ${chs.limits?.maxRecordRows ?? 'none'}`,
        }),
        createNode(doc, 'p', {
          className: 'missions-line',
          text: `Templates ${challenges.templates.length} across ${formatList(challenges.families)}`,
        }));
      challengesSection.appendChild(challengesSummaryNode);
      const offerToggle = ui.button(chs.offersEnabled ? 'Disable offers' : 'Enable offers', {
        id: 'missions-challenge-toggle-offers',
        className: 'settings-button missions-action',
        attributes: {
          'data-intent': 'challengeSetOffersEnabled',
          'data-offers-enabled': chs.offersEnabled ? 'true' : 'false',
        },
        onClick: () => sendIntentWithRefresh('challengeSetOffersEnabled', { enabled: !chs.offersEnabled }, offerToggle),
      });
      const requestOfferButton = ui.button('Request offer', {
        id: 'missions-challenge-request-offer',
        className: 'settings-button missions-action',
        attributes: { 'data-intent': 'challengeRequestOffer' },
        onClick: () => sendIntentWithRefresh('challengeRequestOffer', {}, requestOfferButton),
      });
      const offerControls = createNode(doc, 'div', { className: 'missions-controls' });
      offerControls.appendChild(offerToggle);
      offerControls.appendChild(requestOfferButton);
      challengesSection.appendChild(offerControls);

      challengesSection.appendChild(createNode(doc, 'h4', { className: 'missions-subtitle', text: 'Challenge templates' }));
      const templatesList = createNode(doc, 'div', { id: 'missions-challenge-templates', className: 'missions-list' });
      if (challenges.templates.length === 0) {
        templatesList.appendChild(createNode(doc, 'p', { className: 'missions-empty', text: 'No challenge templates available.' }));
      }
      for (const template of challenges.templates) {
        const thresholdPart = typeof template.thresholdKey === 'string' && template.thresholdKey.length > 0
          ? ` · threshold ${template.thresholdKey} [${template.thresholdUnit ?? 'none'}] default ${template.thresholdDefault ?? 'none'}`
          : '';
        templatesList.appendChild(createNode(doc, 'p', {
          id: `missions-challenge-template-${template.templateId}`,
          className: 'missions-line missions-template',
          attrs: {
            'data-template-id': template.templateId,
            'data-template-version': template.templateVersion ?? '',
            'data-family': template.family ?? '',
            'data-objective-kind': template.objectiveKind ?? '',
            'data-objective-signature': template.objectiveSignature ?? '',
            'data-evaluator-id': template.evaluatorId ?? '',
            'data-threshold-key': template.thresholdKey ?? '',
            'data-threshold-unit': template.thresholdUnit ?? '',
            'data-session-kinds': Array.isArray(template.sessionKinds) ? template.sessionKinds.join(',') : '',
          },
          text: `${template.templateId} v${template.templateVersion ?? '?'} · ${template.title ?? 'unknown'} · family ${template.family ?? 'unknown'} · ${template.objectiveKind ?? 'unknown'}${thresholdPart} · prerequisites ${formatList(template.prerequisites ?? [])}`,
        }));
      }
      challengesSection.appendChild(templatesList);

      challengesSection.appendChild(createNode(doc, 'h4', { className: 'missions-subtitle', text: 'Active offer' }));
      const offerNode = describeAttempt(doc, challenges.activeOffer, 'missions-challenge-offer');
      challengesSection.appendChild(offerNode ?? createNode(doc, 'p', {
        id: 'missions-challenge-offer',
        className: 'missions-empty',
        text: 'No active offer.',
      }));
      challengesSection.appendChild(createNode(doc, 'h4', { className: 'missions-subtitle', text: 'Active attempt' }));
      const instanceNode = describeAttempt(doc, challenges.activeInstance, 'missions-challenge-instance');
      challengesSection.appendChild(instanceNode ?? createNode(doc, 'p', {
        id: 'missions-challenge-instance',
        className: 'missions-empty',
        text: 'No active challenge instance.',
      }));
      challengesSection.appendChild(createNode(doc, 'h4', { className: 'missions-subtitle', text: 'Last result' }));
      const lastResultNode = describeAttempt(doc, challenges.lastResult, 'missions-challenge-last-result');
      challengesSection.appendChild(lastResultNode ?? createNode(doc, 'p', {
        id: 'missions-challenge-last-result',
        className: 'missions-empty',
        text: 'No challenge result yet.',
      }));
      if (challenges.lastResult && challenges.lastResult.bestRecord) {
        const best = challenges.lastResult.bestRecord;
        challengesSection.appendChild(createNode(doc, 'p', {
          id: 'missions-challenge-last-best-record',
          className: 'missions-line',
          text: `Best record: ${best.recordKey ?? 'none'} · progress ${best.progress ?? 'none'} / ${best.target ?? 'none'} · relativeTimeTicks ${best.relativeTimeTicks ?? 'none'} · incidents ${best.incidents ?? 'none'} / ${best.incidentBudget ?? 'none'} · measuredValue ${best.measuredValue ?? 'none'} · status ${best.status ?? 'none'} · success ${best.success ?? 'none'}`,
        }));
      }
      const actions = challenges.actions;
      const actionRow = createNode(doc, 'div', { className: 'missions-controls' });
      const actionDefs = [
        ['accept', 'challengeAccept', 'Accept', 'missions-challenge-accept', { offerId: challenges.activeOffer ? challenges.activeOffer.offerId : undefined }],
        ['decline', 'challengeDecline', 'Decline', 'missions-challenge-decline', { offerId: challenges.activeOffer ? challenges.activeOffer.offerId : undefined }],
        ['tryAgain', 'challengeRetry', 'Try again', 'missions-challenge-retry', {}],
        ['continueDriving', 'challengeContinueDriving', 'Continue driving', 'missions-challenge-continue', {}],
      ];
      for (const [actionKey, intentName, label, id, payloadBase] of actionDefs) {
        const action = actions[actionKey];
        const enabled = action && action.enabled === true;
        const disabledReason = action
          ? (action.disabledReason ?? action.reason ?? null)
          : 'ACTION_UNAVAILABLE';
        const payload = { ...payloadBase };
        if (payload.offerId === undefined) delete payload.offerId;
        const button = ui.button(label, {
          id,
          className: 'settings-button missions-action',
          disabled: !enabled,
          attributes: {
            'data-intent': intentName,
            'data-action': actionKey,
            'data-enabled': enabled ? 'true' : 'false',
            'data-disabled-reason': enabled ? '' : (disabledReason ?? 'DISABLED'),
            'aria-label': enabled ? label : `${label} (disabled: ${disabledReason ?? 'DISABLED'})`,
          },
          onClick: () => sendIntentWithRefresh(intentName, payload, button),
        });
        actionRow.appendChild(button);
        actionRow.appendChild(createNode(doc, 'span', {
          id: `${id}-reason`,
          className: 'missions-action-reason',
          attrs: {
            'data-action-reason': actionKey,
            'data-disabled-reason': enabled ? '' : (disabledReason ?? 'DISABLED'),
            'data-enabled': enabled ? 'true' : 'false',
          },
          text: enabled ? 'enabled' : `disabled: ${disabledReason ?? 'DISABLED'}`,
        }));
      }
      challengesSection.appendChild(actionRow);

      challengesSection.appendChild(createNode(doc, 'h4', { className: 'missions-subtitle', text: 'Discovered records' }));
      const recordsList = createNode(doc, 'div', { id: 'missions-challenge-records', className: 'missions-list' });
      if (challenges.records.length === 0) {
        recordsList.appendChild(createNode(doc, 'p', { className: 'missions-empty', text: 'No challenge records yet.' }));
      }
      challenges.records.forEach((record, index) => {
        const rowNode = createNode(doc, 'div', {
          id: `missions-challenge-record-${index}`,
          className: 'missions-card missions-record-row',
          attrs: {
            'data-record-key': record.recordKey ?? '',
            'data-template-id': record.templateId ?? '',
            'data-template-version': record.templateVersion ?? '',
            'data-progress': record.progress ?? '',
            'data-target': record.target ?? '',
            'data-success': record.success === true ? 'true' : 'false',
          },
        });
        rowNode.appendChild(createNode(doc, 'p', {
          className: 'missions-line',
          text: `Record ${record.recordKey ?? 'none'} · ${record.templateId ?? 'unknown'} v${record.templateVersion ?? '?'} (${record.family ?? 'unknown'}) · progress ${record.progress ?? 'none'} / ${record.target ?? 'none'} · incidents ${record.incidents ?? 'none'} / ${record.incidentBudget ?? 'none'} · relativeTimeTicks ${record.relativeTimeTicks ?? 'none'} · measuredValue ${record.measuredValue ?? 'none'} · familyQuality ${record.familyQuality ? JSON.stringify(record.familyQuality) : 'none'} · rankVector ${formatList(record.rankVector)} · rewardKey ${record.rewardKey ?? 'none'} · xpEligible ${record.xpEligible} · status ${record.status ?? 'none'} · success ${record.success} · verdict ${record.verdictFingerprint ?? 'none'}`,
        }));
        recordsList.appendChild(rowNode);
      });
      challengesSection.appendChild(recordsList);

      challengesSection.appendChild(createNode(doc, 'h4', { className: 'missions-subtitle', text: 'Today\'s three daily missions' }));
      const challengeDailyHost = createNode(doc, 'div', {
        id: 'missions-challenge-daily',
        className: 'missions-list',
      });
      renderDailyInto(doc, challengeDailyHost, projection.daily, { idPrefix: 'missions-challenge-daily', compact: true });
      challengesSection.appendChild(challengeDailyHost);
    }
    ui.add(challengesSection);
  }

  function renderDailyInto(doc, container, daily, options) {
    const prefix = options.idPrefix;
    if (!daily || daily.ok !== true) {
      container.appendChild(createNode(doc, 'p', {
        id: `${prefix}-unavailable`,
        className: 'missions-empty',
        text: 'Daily read model unavailable.',
      }));
      return;
    }
    const compact = options.compact === true;
    const summary = daily.summary;
    container.appendChild(createNode(doc, 'p', {
      id: `${prefix}-summary`,
      className: 'missions-line missions-summary-line',
      attrs: {
        'data-day-state': summary.dayState ?? '',
        'data-daily-date': summary.dailyDate ?? '',
        'data-timezone': summary.calendarTimeZone ?? '',
        'data-offset-minutes': summary.utcOffsetMinutes ?? '',
        'data-expires-at': summary.resetAtMs ?? '',
        'data-generator-version': summary.generatorVersion ?? '',
        'data-template-catalog-version': summary.templateCatalogVersion ?? '',
      },
      text: `Daily date: ${summary.dailyDate ?? 'none'} · day state ${summary.dayState ?? 'none'} · timezone ${summary.calendarTimeZone ?? 'none'} (UTC offset ${summary.utcOffsetMinutes ?? 'none'} min) · reset at expiresAt ${summary.resetAtMs ?? 'none'} ms · generator ${summary.generatorVersion ?? 'none'} / templates ${summary.templateCatalogVersion ?? 'none'} · capability gaps ${formatList(summary.capabilityGaps)} · capability drift ${summary.capabilityDrift ? JSON.stringify(summary.capabilityDrift) : 'none'}`,
    }));
    const rowsContainer = createNode(doc, 'div', { id: `${prefix}-rows`, className: 'missions-list' });
    if (daily.rows.length === 0) {
      rowsContainer.appendChild(createNode(doc, 'p', {
        id: `${prefix}-empty`,
        className: 'missions-empty',
        text: 'No daily mission rows generated yet.',
      }));
    }
    for (const row of daily.rows) {
      const card = createNode(doc, 'div', {
        id: `${prefix}-row-${row.slot}`,
        className: 'missions-card',
        attrs: {
          'data-slot': row.slot ?? '',
          'data-instance-id': row.instanceId ?? '',
          'data-template-id': row.templateId ?? '',
          'data-family': row.family ?? '',
          'data-state': row.state ?? '',
          'data-close-reason': row.closeReason ?? '',
          'data-progress': row.progress ?? '',
          'data-target': row.target ?? '',
          'data-reward-granted': row.reward ? 'true' : 'false',
        },
      });
      card.appendChild(createNode(doc, 'p', {
        className: 'missions-line missions-card-title',
        text: `Slot ${row.slot ?? '?'} · ${row.templateId ?? 'unknown'} (${row.family ?? 'unknown'}) · ${row.titleKey ?? ''}`,
      }));
      if (!compact) {
        card.appendChild(createNode(doc, 'p', {
          className: 'missions-line',
          text: `Description key: ${row.descriptionKey ?? 'none'} · source ${row.source ?? 'none'} · bridge ${row.bridgeTemplateId ?? 'none'}`,
        }));
      }
      card.appendChild(createNode(doc, 'p', {
        className: 'missions-line',
        text: `Objective: ${row.objectiveType ?? 'unknown'} · progress ${row.progress} / ${row.target} (remaining ${row.remaining ?? 'none'}) · zone ${row.zone ?? 'none'} · control requirement ${row.controlRequirement ?? 'none'} · allowsManual ${row.allowsManual} · learningKey ${row.learningKey ?? 'none'} · minRating ${row.minRating ?? 'none'} · requireComfort ${row.requireComfort} · mixedProportion ${row.mixedProportion ?? 'none'}`,
      }));
      card.appendChild(renderProgressBar(
        doc,
        `Slot ${row.slot} objective progress`,
        row.progress,
        row.target,
        { 'data-daily-progress': row.slot ?? '' },
      ));
      card.appendChild(createNode(doc, 'p', {
        className: 'missions-line',
        text: `State: ${row.state ?? 'none'}${row.closeReason ? ` · close reason ${row.closeReason}` : ''} · expired ${row.expired} · failed ${row.failed} · completed ${row.completed} · expiredAtMs ${row.expiredAtMs ?? 'none'}`,
      }));
      card.appendChild(createNode(doc, 'p', {
        className: 'missions-line',
        text: `Window: ${row.window ? `windowTicks ${row.window.windowTicks ?? 'none'} · startedTick ${row.window.startedTick ?? 'none'} · deadlineTick ${row.window.deadlineTick ?? 'none'} · closed ${row.window.closed}` : 'none'} · startedTick ${row.startedTick ?? 'none'} · deadlineTick ${row.deadlineTick ?? 'none'} · incident budget ${row.incidentBudget ?? 'none'} · incidents ${row.incidents} · mode mismatches ${row.modeMismatches}`,
      }));
      card.appendChild(createNode(doc, 'p', {
        className: 'missions-line',
        text: `Last ride: ${describeRide(row.lastRide)} · observed mode (last ride) ${row.lastRide ? row.lastRide.mode ?? 'none' : 'none'} · lastRideDurationTicks ${row.lastRideDurationTicks ?? 'none'} · completedTick ${row.completedTick ?? 'none'} · closedTick ${row.closedTick ?? 'none'}`,
      }));
      card.appendChild(createNode(doc, 'p', {
        className: 'missions-line',
        text: `Reward promised (authored): ${describeReward(row.rewardPromised)} · reward granted: ${row.reward ? `${row.reward.status ?? 'UNKNOWN'} ${row.reward.rewardIdentity ?? ''} ${formatXpMicro(row.reward.amountMicroXp)} (${row.reward.amountMicroXp} micro-XP) at tick ${row.reward.tick ?? 'none'}` : 'none'}`,
      }));
      rowsContainer.appendChild(card);
    }
    container.appendChild(rowsContainer);
    if (daily.rewards.length > 0) {
      const rewardsNode = createNode(doc, 'div', { id: `${prefix}-rewards`, className: 'missions-list' });
      for (const reward of daily.rewards) {
        rewardsNode.appendChild(createNode(doc, 'p', {
          id: `${prefix}-reward-${String(reward.instanceId ?? reward.rewardIdentity ?? 'unknown').replace(/[^A-Za-z0-9_-]/g, '_')}`,
          className: 'missions-line',
          attrs: {
            'data-reward-identity': reward.rewardIdentity ?? '',
            'data-reward-status': reward.status ?? '',
          },
          text: `Granted daily reward: ${describeReward(reward)} · rewardIdentity ${reward.rewardIdentity ?? 'none'} · tick ${reward.tick ?? 'none'}`,
        }));
      }
      container.appendChild(rewardsNode);
    }
  }

  const intents = {
    campaignStart: (payload) => service.campaignStart(payload),
    campaignReplay: (payload) => service.campaignReplay(payload),
    tutorialStart: () => service.tutorialStart(),
    tutorialPause: () => service.tutorialPause(),
    tutorialResume: () => service.tutorialResume(),
    tutorialRetry: () => service.tutorialRetry(),
    tutorialSkipStep: () => service.tutorialSkipStep(),
    tutorialSkipTutorial: () => service.tutorialSkipTutorial(),
    dailyClaim: () => service.dailyClaim(),
    challengeAccept: (payload) => service.challengeAccept(payload),
    challengeDecline: (payload) => service.challengeDecline(payload),
    challengeRetry: () => service.challengeRetry(),
    challengeRequestOffer: () => service.challengeRequestOffer(),
    challengeSetOffersEnabled: (payload) => service.challengeSetOffersEnabled(payload),
    challengeContinueDriving: () => service.challengeContinueDriving(),
  };

  panel = host.createPanel({
    id: MISSIONS_PANEL_ID,
    title: 'Missions & progress',
    description: 'Read-only projections of campaign, tutorial, daily missions, XP progress and challenges. Actions send intents through host ports and show real result/refusal/duplicate codes.',
    trigger: false,
    read: () => service.read(),
    render,
    intents,
  });

  return Object.freeze({
    id: MISSIONS_PANEL_ID,
    panel,
    stats() {
      return Object.freeze({
        ...panel.stats(),
        service: service.stats(),
      });
    },
    dispose() {
      return panel.dispose();
    },
  });
}
