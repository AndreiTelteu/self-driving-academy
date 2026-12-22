/**
 * Live economy HUD (PBI 348): one accessible `role="status"` strip projecting
 * the real KPI/economy read models at <=10 Hz with zero listeners.
 *
 * Responsibility: project the compact KPI store day/month/totals read models,
 * ledger/review counters and the last observed ride into a changed-lines-only
 * DOM strip showing simulated day/month labels (never a real calendar). It
 * never keeps a ledger/store/clock, never scans history and never touches XP.
 * Invariants: one role="status" element, zero event listeners, no charts,
 * tables, dialogs or hotkeys, no reads while inactive/closed, at most one read
 * per 12 fixed ticks (10 Hz at 120 Hz), only changed lines are written, and
 * every projection structurally reports historyScans: 0 / ledgerScans: 0 /
 * xpWrites: 0.
 * Contract: projectEconomyHud(input), formatMinorUnitsSda(minorUnits),
 * formatRatingRatio(ratingSum, reviewCount, options),
 * createEconomyHudService({ kpi, ledger?, reviews?, clock?, getTick?,
 * getLastRide? }), createEconomyHud({ document?, parent?, service|read?,
 * isActive?, active?, id? }) -> { element, update(tick), setActive(bool),
 * isActive(), stats(), lineText(key), dispose() }.
 */

export const ECONOMY_HUD_VERSION = '348-economy-hud-v1';
export const ECONOMY_HUD_ID = 'economy-hud';
export const ECONOMY_HUD_TICK_HZ = 120;
export const ECONOMY_HUD_REFRESH_HZ = 10;
/** 120 Hz / 10 Hz = 12 fixed ticks; never refresh faster while active. */
export const ECONOMY_HUD_REFRESH_TICKS = 12;

export const ECONOMY_HUD_CODES = Object.freeze({
  UPDATED: 'UPDATED',
  SKIPPED_UNCHANGED: 'SKIPPED_UNCHANGED',
  SKIPPED_THROTTLED: 'SKIPPED_THROTTLED',
  SKIPPED_CLOSED: 'SKIPPED_CLOSED',
  SKIPPED_INACTIVE: 'SKIPPED_INACTIVE',
  INVALID_TICK: 'INVALID_TICK',
  READ_FAILED: 'READ_FAILED',
});

export const ECONOMY_HUD_LINE_KEYS = Object.freeze([
  'period',
  'revenue',
  'rides',
  'rating',
  'exposure',
  'session',
  'counters',
  'lastRide',
]);

const DETAIL_LINE_KEYS = new Set(['exposure', 'session', 'counters', 'lastRide']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  if (!Object.isFrozen(value)) Object.freeze(value);
  return value;
}

function validTick(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function intOrNull(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

/** Exact SDA rendering from integer minor units; never fabricates a value. */
export function formatMinorUnitsSda(minorUnits) {
  if (minorUnits === null || minorUnits === undefined) return 'no data';
  if (typeof minorUnits !== 'number' || !Number.isFinite(minorUnits)) return 'n/a';
  const rounded = Math.trunc(minorUnits);
  const sign = rounded < 0 ? '-' : '';
  const abs = Math.abs(rounded);
  const major = Math.floor(abs / 100);
  const cents = abs % 100;
  if (cents === 0) return `${sign}${major} SDA`;
  return `${sign}${major}.${String(cents).padStart(2, '0')} SDA`;
}

/**
 * Exact rating mean `ratingSum / reviewCount` display. NO_DATA and NO_REVIEWS
 * stay explicit and are never turned into `0`.
 */
export function formatRatingRatio(ratingSum, reviewCount, options = {}) {
  const state = options && typeof options === 'object' ? options.state : null;
  const reason = options && typeof options === 'object' ? options.reason : null;
  if (state === 'NO_DATA' || reason === 'NO_DATA') return 'no data';
  if (intOrNull(reviewCount) === null || intOrNull(ratingSum) === null || reviewCount <= 0) {
    return reason === 'NO_REVIEWS' || reviewCount === 0 ? 'NO_REVIEWS' : 'n/a';
  }
  const mean = ratingSum / reviewCount;
  const text = Number.isInteger(mean) ? String(mean) : String(Number(mean.toFixed(4)));
  return `${text} (ratingSum ${ratingSum} / reviewCount ${reviewCount})`;
}

function emptyBucketSummary(kind) {
  return {
    kind,
    state: 'NO_DATA',
    hasData: false,
    revenueMinorUnits: null,
    completedRides: null,
    failedRides: null,
    cancelledRides: null,
    terminalRides: null,
    reviewCount: null,
    ratingSum: null,
    ratingHistogram: null,
    meanRating: null,
    ratingState: 'UNAVAILABLE',
    ratingReason: 'NO_DATA',
    exposureTicks: null,
    exposureSeconds: null,
    exposureState: 'NO_DATA',
    exposureReason: 'NO_DATA',
    exposureUncertifiedTicks: null,
    exposureUncertifiedSeconds: null,
    exposureUncertifiedCount: null,
  };
}

function summarizeBucket(bucket, kind) {
  if (!isPlainObject(bucket)) return deepFreeze(emptyBucketSummary(kind));
  if (bucket.state === 'NO_DATA' || bucket.state === undefined) {
    const summary = emptyBucketSummary(kind);
    summary.periodId = typeof bucket.periodId === 'string' ? bucket.periodId : null;
    summary.dayNumber = intOrNull(bucket.dayNumber);
    summary.dayOfMonth = intOrNull(bucket.dayOfMonth);
    summary.monthNumber = intOrNull(bucket.monthNumber);
    summary.day = intOrNull(bucket.day);
    summary.month = intOrNull(bucket.month);
    summary.startTick = intOrNull(bucket.startTick);
    summary.endTick = intOrNull(bucket.endTick);
    return deepFreeze(summary);
  }
  const reviewCount = intOrNull(bucket.reviewCount) ?? 0;
  const ratingSum = intOrNull(bucket.ratingSum) ?? 0;
  const availableReviews = reviewCount > 0;
  const meanRating = availableReviews ? ratingSum / reviewCount : null;
  const ratingState = bucket.ratingState
    ?? (availableReviews ? 'AVAILABLE' : 'UNAVAILABLE');
  const ratingReason = bucket.ratingUnavailableReason
    ?? bucket.ratingReason
    ?? (availableReviews ? null : 'NO_REVIEWS');
  const summary = {
    kind,
    periodId: typeof bucket.periodId === 'string' ? bucket.periodId : null,
    state: bucket.state,
    hasData: true,
    day: intOrNull(bucket.day),
    dayOfMonth: intOrNull(bucket.dayOfMonth),
    dayNumber: intOrNull(bucket.dayNumber),
    month: intOrNull(bucket.month),
    monthNumber: intOrNull(bucket.monthNumber),
    startTick: intOrNull(bucket.startTick),
    endTick: intOrNull(bucket.endTick),
    reportTick: intOrNull(bucket.reportTick),
    completeness: typeof bucket.completeness === 'string' ? bucket.completeness : null,
    partial: bucket.partial === true,
    revenueMinorUnits: intOrNull(bucket.revenueMinorUnits),
    completedRides: intOrNull(bucket.completedRides),
    failedRides: intOrNull(bucket.failedRides),
    cancelledRides: intOrNull(bucket.cancelledRides),
    terminalRides: intOrNull(bucket.terminalRides),
    reviewCount: intOrNull(bucket.reviewCount),
    ratingSum: intOrNull(bucket.ratingSum),
    ratingHistogram: Array.isArray(bucket.ratingHistogram)
      ? Object.freeze(bucket.ratingHistogram.slice())
      : null,
    meanRating,
    ratingState,
    ratingReason,
    exposureTicks: intOrNull(bucket.exposureTicks),
    exposureSeconds: finiteOrNull(bucket.exposureSeconds),
    exposureState: typeof bucket.exposureState === 'string' ? bucket.exposureState : null,
    exposureReason: typeof bucket.exposureReason === 'string' ? bucket.exposureReason : null,
    exposureUncertifiedTicks: intOrNull(bucket.exposureUncertifiedTicks),
    exposureUncertifiedSeconds: finiteOrNull(bucket.exposureUncertifiedSeconds),
    exposureUncertifiedCount: intOrNull(bucket.exposureUncertifiedCount),
  };
  return deepFreeze(summary);
}

function summarizeTotals(totals) {
  if (!isPlainObject(totals)) {
    return deepFreeze({
      state: 'NO_DATA',
      hasData: false,
      revenueMinorUnits: null,
      completedRides: null,
      failedRides: null,
      cancelledRides: null,
      terminalRides: null,
      reviewCount: null,
      ratingSum: null,
      meanRating: null,
      ratingState: 'UNAVAILABLE',
      ratingReason: 'NO_DATA',
      exposureTicks: null,
      exposureSeconds: null,
      exposureState: 'NO_DATA',
      exposureReason: 'NO_DATA',
    });
  }
  if (totals.state === 'NO_DATA' || totals.state === undefined) {
    return deepFreeze({
      state: 'NO_DATA',
      hasData: false,
      revenueMinorUnits: null,
      completedRides: null,
      failedRides: null,
      cancelledRides: null,
      terminalRides: null,
      reviewCount: null,
      ratingSum: null,
      meanRating: null,
      ratingState: 'UNAVAILABLE',
      ratingReason: 'NO_DATA',
      exposureTicks: null,
      exposureSeconds: null,
      exposureState: 'NO_DATA',
      exposureReason: 'NO_DATA',
    });
  }
  const reviewCount = intOrNull(totals.reviewCount) ?? 0;
  const ratingSum = intOrNull(totals.ratingSum) ?? 0;
  const availableReviews = reviewCount > 0;
  return deepFreeze({
    state: totals.state,
    hasData: true,
    revenueMinorUnits: intOrNull(totals.revenueMinorUnits),
    completedRides: intOrNull(totals.completedRides),
    failedRides: intOrNull(totals.failedRides),
    cancelledRides: intOrNull(totals.cancelledRides),
    terminalRides: intOrNull(totals.terminalRides),
    reviewCount: intOrNull(totals.reviewCount),
    ratingSum: intOrNull(totals.ratingSum),
    meanRating: availableReviews ? ratingSum / reviewCount : null,
    ratingState: totals.ratingState ?? (availableReviews ? 'AVAILABLE' : 'UNAVAILABLE'),
    ratingReason: totals.ratingUnavailableReason ?? totals.ratingReason
      ?? (availableReviews ? null : 'NO_REVIEWS'),
    exposureTicks: intOrNull(totals.exposureTicks),
    exposureSeconds: finiteOrNull(totals.exposureSeconds),
    exposureState: typeof totals.exposureState === 'string' ? totals.exposureState : null,
    exposureReason: typeof totals.exposureReason === 'string' ? totals.exposureReason : null,
    eventCount: intOrNull(totals.eventCount),
  });
}

function exposureText(bucket) {
  if (!bucket || bucket.state === 'NO_DATA' || bucket.exposureState === 'NO_DATA' || bucket.exposureState === null) {
    return 'no data';
  }
  if (bucket.exposureState === 'NOT_CERTIFIED') {
    const uncertified = finiteOrNull(bucket.exposureUncertifiedSeconds) ?? 0;
    return `NOT_CERTIFIED (${bucket.exposureSeconds ?? 0} s certified, ${uncertified} s uncertified)`;
  }
  if (bucket.exposureState === 'CERTIFIED') return `${bucket.exposureSeconds ?? 0} s CERTIFIED`;
  if (bucket.exposureState === 'NO_EXPOSURE') return 'NO_EXPOSURE';
  return String(bucket.exposureState);
}

function ratingText(bucket) {
  if (!bucket) return 'no data';
  if (bucket.state === 'NO_DATA') return 'no data';
  return formatRatingRatio(bucket.ratingSum, bucket.reviewCount, {
    state: bucket.state,
    reason: bucket.ratingReason,
  });
}

function ridesText(bucket) {
  if (!bucket || bucket.state === 'NO_DATA') return 'no data';
  return `${bucket.terminalRides ?? 0} (completed ${bucket.completedRides ?? 0}, failed ${bucket.failedRides ?? 0}, cancelled ${bucket.cancelledRides ?? 0})`;
}

function revenueText(bucket) {
  if (!bucket || bucket.state === 'NO_DATA') return 'no data';
  return formatMinorUnitsSda(bucket.revenueMinorUnits);
}

function lastRideSummary(lastRide) {
  if (!isPlainObject(lastRide)) return null;
  const settlement = isPlainObject(lastRide.settlement) ? lastRide.settlement : lastRide;
  const rideId = typeof settlement.rideId === 'string'
    ? settlement.rideId
    : (typeof lastRide.rideId === 'string' ? lastRide.rideId : null);
  if (rideId === null) return null;
  const state = settlement.terminalState ?? settlement.state ?? lastRide.terminalState ?? lastRide.state ?? null;
  const reason = settlement.terminalReason ?? settlement.reason ?? lastRide.reason ?? null;
  const revenueMinorUnits = intOrNull(settlement.revenueMinorUnits ?? lastRide.revenueMinorUnits);
  const tick = intOrNull(settlement.tick ?? lastRide.tick);
  return deepFreeze({
    rideId,
    state: typeof state === 'string' ? state : null,
    reason: typeof reason === 'string' ? reason : null,
    revenueMinorUnits,
    tick,
  });
}

function countersSummary(ledgerStats, reviewsReadModel) {
  const ledgerCounters = isPlainObject(ledgerStats?.counters) ? ledgerStats.counters : null;
  const reviewCounters = isPlainObject(reviewsReadModel?.counters) ? reviewsReadModel.counters : null;
  const ledgerDuplicates = intOrNull(ledgerCounters?.duplicates);
  const civiliansRejected = intOrNull(ledgerCounters?.civiliansRejected);
  const rejectedMissingQuote = intOrNull(ledgerCounters?.rejectedMissingQuote);
  const rejectedSettlementNotFound = intOrNull(ledgerCounters?.rejectedSettlementNotFound);
  const rejectedAdjustmentExceeds = intOrNull(ledgerCounters?.rejectedAdjustmentExceeds);
  const rejected = [civiliansRejected, rejectedMissingQuote, rejectedSettlementNotFound, rejectedAdjustmentExceeds]
    .every((value) => value !== null)
    ? civiliansRejected + rejectedMissingQuote + rejectedSettlementNotFound + rejectedAdjustmentExceeds
    : null;
  return deepFreeze({
    ledgerAvailable: ledgerCounters !== null,
    reviewsAvailable: reviewCounters !== null,
    settleDuplicates: ledgerDuplicates,
    rejected,
    civiliansRejected,
    rejectedMissingQuote,
    rejectedSettlementNotFound,
    rejectedAdjustmentExceeds,
    skippedScenarioReset: intOrNull(ledgerCounters?.skippedScenarioReset),
    adjustmentsApplied: intOrNull(ledgerCounters?.adjustmentsApplied),
    reviewRecorded: intOrNull(reviewCounters?.recorded),
    reviewDuplicates: intOrNull(reviewCounters?.duplicates),
    reviewRejected: intOrNull(reviewCounters?.rejected),
    reviewReissued: intOrNull(reviewCounters?.reissued),
    reviewSkipped: intOrNull(reviewCounters?.skipped),
  });
}

function dateLabels(input) {
  const date = isPlainObject(input.date) ? input.date : null;
  const day = input.day && typeof input.day === 'object' ? input.day : null;
  const month = input.month && typeof input.month === 'object' ? input.month : null;
  const dayNumber = intOrNull(date?.dayNumber) ?? intOrNull(day?.dayNumber);
  const dayOfMonth = intOrNull(date?.dayOfMonth) ?? intOrNull(day?.dayOfMonth) ?? intOrNull(date?.day);
  const monthNumber = intOrNull(date?.monthNumber) ?? intOrNull(month?.monthNumber) ?? intOrNull(date?.month);
  return deepFreeze({
    dayNumber,
    dayOfMonth,
    monthNumber,
    dayLabel: dayNumber === null
      ? 'Simulated day: no data'
      : `Simulated day ${dayNumber} (day ${dayOfMonth ?? '?'} of the simulated month)`,
    monthLabel: monthNumber === null
      ? 'Simulated month: no data'
      : `Simulated month ${monthNumber}`,
  });
}

/**
 * Pure economy HUD projection. Copies real KPI/ledger/review read models and
 * produces deterministic line text; missing buckets remain "no data" and
 * zero-review periods remain explicit NO_REVIEWS.
 */
export function projectEconomyHud(input = {}) {
  const source = isPlainObject(input) ? input : {};
  const tick = validTick(source.tick) ? source.tick : 0;
  const day = summarizeBucket(source.day, 'DAY');
  const month = summarizeBucket(source.month, 'MONTH');
  const session = summarizeTotals(source.totals);
  const labels = dateLabels({ date: source.date, day, month });
  const counters = countersSummary(source.ledgerStats, source.reviews);
  const lastRide = lastRideSummary(source.lastRide);

  const lines = {
    period: `${labels.dayLabel} · ${labels.monthLabel}`,
    revenue: `Revenue — simulated day: ${revenueText(day)} · simulated month: ${revenueText(month)} · session: ${session.state === 'NO_DATA' ? 'no data' : formatMinorUnitsSda(session.revenueMinorUnits)}`,
    rides: `Terminal rides — simulated day: ${ridesText(day)} · simulated month: ${ridesText(month)} · session: ${session.state === 'NO_DATA' ? 'no data' : ridesText(session)}`,
    rating: `Rating — simulated day: ${ratingText(day)} · simulated month: ${ratingText(month)} · session: ${ratingText(session)}`,
    exposure: `Exposure — simulated day: ${exposureText(day)} · simulated month: ${exposureText(month)} · session: ${exposureText(session)}`,
    session: `Session totals — revenue: ${session.state === 'NO_DATA' ? 'no data' : formatMinorUnitsSda(session.revenueMinorUnits)} · terminal rides: ${session.state === 'NO_DATA' ? 'no data' : session.terminalRides} · completed: ${session.state === 'NO_DATA' ? 'no data' : session.completedRides} · reviews: ${session.state === 'NO_DATA' ? 'no data' : session.reviewCount} · mean rating: ${ratingText(session)}`,
    counters: `Counters — settle duplicates: ${counters.settleDuplicates ?? 'unavailable'} · rejected: ${counters.rejected ?? 'unavailable'} · review recorded: ${counters.reviewRecorded ?? 'unavailable'} · review duplicates: ${counters.reviewDuplicates ?? 'unavailable'} · review rejected: ${counters.reviewRejected ?? 'unavailable'}`,
    lastRide: lastRide === null
      ? 'Last ride: none'
      : `Last ride: ${lastRide.rideId} · ${lastRide.state ?? 'unknown'} · ${formatMinorUnitsSda(lastRide.revenueMinorUnits)}${lastRide.reason ? ` · ${lastRide.reason}` : ''}${lastRide.tick !== null ? ` · tick ${lastRide.tick}` : ''}`,
  };

  return deepFreeze({
    ok: true,
    version: ECONOMY_HUD_VERSION,
    kind: 'ECONOMY_HUD_PROJECTION',
    tick,
    active: source.active !== false,
    labels,
    date: deepFreeze({
      dayNumber: labels.dayNumber,
      dayOfMonth: labels.dayOfMonth,
      monthNumber: labels.monthNumber,
    }),
    day,
    month,
    session,
    counters,
    lastRide,
    lines,
    text: ECONOMY_HUD_LINE_KEYS.map((key) => lines[key]).join(' | '),
    historyScans: 0,
    ledgerScans: 0,
    reviewScans: 0,
    xpWrites: 0,
    xpDebits: 0,
    sideEffects: deepFreeze({
      xpWrites: 0,
      xpDebits: 0,
      xpCredits: 0,
      negativeCredits: false,
      profileWrites: 0,
      demandWrites: 0,
    }),
  });
}

/**
 * UI read service over real domain read models. It owns no ledger/store/clock
 * and never writes domain state; every read invokes only incremental read
 * methods of the injected owners.
 */
export function createEconomyHudService(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createEconomyHudService requires an options object');
  const { kpi, ledger, reviews, clock } = options;
  if (!kpi || typeof kpi !== 'object') throw new TypeError('createEconomyHudService requires a KPI store');
  const canReadBuckets = typeof kpi.readDay === 'function'
    && typeof kpi.readMonth === 'function'
    && typeof kpi.totals === 'function';
  if (!canReadBuckets && typeof kpi.readModel !== 'function') {
    throw new TypeError('createEconomyHudService requires kpi.readDay/readMonth/totals or kpi.readModel');
  }
  const getTick = typeof options.getTick === 'function' ? options.getTick : () => 0;
  const getLastRide = typeof options.getLastRide === 'function' ? options.getLastRide : () => null;
  const counters = {
    reads: 0,
    errors: 0,
    lastFailure: null,
    historyScans: 0,
    ledgerScans: 0,
    reviewScans: 0,
  };

  function resolveTick(value) {
    if (validTick(value)) return value;
    const fromHost = getTick();
    return validTick(fromHost) ? fromHost : 0;
  }

  function safeCall(fn, fallback) {
    try {
      return fn();
    } catch {
      return fallback;
    }
  }

  function read(tickInput) {
    const tick = resolveTick(tickInput);
    counters.reads += 1;
    try {
      let day;
      let month;
      let totals;
      if (canReadBuckets) {
        day = kpi.readDay(tick);
        month = kpi.readMonth(tick);
        totals = kpi.totals();
      } else {
        const model = kpi.readModel({ tick, months: 1, days: 1 });
        day = model.currentDay;
        month = model.currentMonth;
        totals = model.cumulative;
      }
      let date = null;
      if (clock) {
        date = safeCall(() => (typeof clock.readModel === 'function' ? clock.readModel().date : clock.date?.()), null);
      }
      const ledgerTotals = ledger && typeof ledger.totals === 'function'
        ? safeCall(() => ledger.totals(), null)
        : null;
      const ledgerStats = ledger && typeof ledger.stats === 'function'
        ? safeCall(() => ledger.stats(), null)
        : null;
      const reviewsModel = reviews && typeof reviews.readModel === 'function'
        ? safeCall(() => reviews.readModel({ includeReviews: false }), null)
        : (reviews && typeof reviews.aggregate === 'function' ? safeCall(() => reviews.aggregate(), null) : null);
      const lastRide = safeCall(() => getLastRide(), null);
      const projection = projectEconomyHud({
        tick,
        date,
        day,
        month,
        totals,
        ledgerTotals,
        ledgerStats,
        reviews: reviewsModel,
        lastRide,
      });
      return deepFreeze({
        ...projection,
        ledgerTotals,
      });
    } catch (error) {
      counters.errors += 1;
      const reason = typeof error?.reason === 'string' ? error.reason : null;
      const message = typeof error?.message === 'string' ? error.message : String(error);
      counters.lastFailure = { tick, reason, message };
      return deepFreeze({
        ok: false,
        version: ECONOMY_HUD_VERSION,
        kind: 'ECONOMY_HUD_PROJECTION',
        code: ECONOMY_HUD_CODES.READ_FAILED,
        tick,
        reason,
        message,
        historyScans: 0,
        ledgerScans: 0,
        reviewScans: 0,
        xpWrites: 0,
      });
    }
  }

  function stats() {
    return deepFreeze({
      version: ECONOMY_HUD_VERSION,
      reads: counters.reads,
      errors: counters.errors,
      lastFailure: counters.lastFailure ? { ...counters.lastFailure } : null,
      historyScans: 0,
      ledgerScans: 0,
      reviewScans: 0,
      xpWrites: 0,
    });
  }

  return Object.freeze({
    version: ECONOMY_HUD_VERSION,
    read,
    stats,
    historyScans: 0,
    ledgerScans: 0,
  });
}

function createNode(doc, tag, attrs = {}) {
  const node = doc.createElement(tag);
  if (attrs.id) node.id = attrs.id;
  if (attrs.className) node.className = attrs.className;
  if (attrs.text !== undefined) node.textContent = String(attrs.text);
  if (attrs.attrs) {
    for (const [name, value] of Object.entries(attrs.attrs)) {
      if (value !== undefined && value !== null && value !== false) node.setAttribute(name, String(value));
    }
  }
  return node;
}

function createIcon(doc) {
  if (typeof doc.createElementNS === 'function') {
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'economy-hud-icon');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M2 12 L6 7 L9 9 L14 3');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.7');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
    return svg;
  }
  return createNode(doc, 'span', {
    className: 'economy-hud-icon',
    text: '◈',
    attrs: { 'aria-hidden': 'true' },
  });
}

/**
 * Mount the single live economy status strip. Lines are updated only when
 * their projected text changes; no event listeners are installed anywhere.
 */
export function createEconomyHud(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createEconomyHud requires an options object');
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.createElement !== 'function') {
    throw new TypeError('createEconomyHud requires a document');
  }
  const parent = options.parent || doc.body;
  if (!parent || typeof parent.appendChild !== 'function') {
    throw new TypeError('createEconomyHud requires a parent element');
  }
  const service = options.service || null;
  const readFn = typeof options.read === 'function'
    ? options.read
    : (service && typeof service.read === 'function' ? (tick) => service.read(tick) : null);
  if (typeof readFn !== 'function') {
    throw new TypeError('createEconomyHud requires a read service or read function');
  }
  const id = typeof options.id === 'string' && options.id ? options.id : ECONOMY_HUD_ID;
  const isActiveGetter = typeof options.isActive === 'function' ? options.isActive : null;
  let activeState = options.active === undefined ? true : Boolean(options.active);
  const getTick = typeof options.getTick === 'function' ? options.getTick : null;
  let disposed = false;
  let lastTick = null;
  let lastHidden = null;

  const element = createNode(doc, 'div', {
    id,
    className: 'economy-hud',
    attrs: {
      role: 'status',
      'aria-live': 'polite',
      'aria-atomic': 'false',
      'aria-label': 'Live simulated economy',
      'data-economy-hud': 'true',
    },
  });
  element.appendChild(createIcon(doc));
  const chips = createNode(doc, 'span', {
    className: 'economy-hud-chips',
    attrs: { 'aria-hidden': 'true' },
  });
  element.appendChild(chips);
  const chipRefs = new Map();
  const chipSpecs = [
    ['period', 'SIM', 'economy-chip-live'],
    ['revenue', 'REV', ''],
    ['rides', 'RIDES', ''],
    ['rating', 'RATING', ''],
    ['lastRide', 'LAST', 'economy-chip-amber'],
  ];
  for (const [key, label, extraClass] of chipSpecs) {
    const chip = createNode(doc, 'span', {
      className: `economy-chip${extraClass ? ` ${extraClass}` : ''}`,
      attrs: { 'data-economy-chip': key },
    });
    const value = createNode(doc, 'b', { text: '—' });
    chip.appendChild(createNode(doc, 'small', { text: label }));
    chip.appendChild(value);
    chips.appendChild(chip);
    chipRefs.set(key, { chip, value, last: '—' });
  }

  const lineElements = new Map();
  const lineValues = new Map();
  for (const key of ECONOMY_HUD_LINE_KEYS) {
    const line = createNode(doc, 'span', {
      className: `economy-hud-line${DETAIL_LINE_KEYS.has(key) ? ' economy-hud-detail' : ''}`,
      attrs: {
        'data-economy-line': key,
        ...(DETAIL_LINE_KEYS.has(key) ? { 'data-economy-detail': 'true' } : {}),
      },
    });
    lineElements.set(key, line);
    lineValues.set(key, '');
    element.appendChild(line);
  }
  parent.appendChild(element);

  function compactRating(bucket) {
    if (!bucket || bucket.state === 'NO_DATA') return 'no data';
    const count = intOrNull(bucket.reviewCount);
    const sum = intOrNull(bucket.ratingSum);
    if (count === null || count <= 0) {
      return bucket.ratingReason === 'NO_REVIEWS' || count === 0 ? 'NO_REVIEWS' : 'n/a';
    }
    if (sum === null) return 'n/a';
    const mean = sum / count;
    return `${Number.isInteger(mean) ? mean : Number(mean.toFixed(2))} / 5`;
  }

  function compactCount(bucket) {
    if (!bucket || bucket.state === 'NO_DATA') return '—';
    const value = intOrNull(bucket.terminalRides);
    return value === null ? '—' : String(value);
  }

  function updateChipsFromProjection(projection) {
    if (!projection || !projection.date || !projection.month || !projection.day) return;
    const dayNumber = intOrNull(projection.date.dayNumber);
    const monthNumber = intOrNull(projection.date.monthNumber);
    const periodText = `${dayNumber === null ? '—' : `D${dayNumber}`} · ${monthNumber === null ? '—' : `M${monthNumber}`}`;
    const revenue = projection.month.state === 'NO_DATA'
      ? 'no data'
      : formatMinorUnitsSda(projection.month.revenueMinorUnits);
    const rides = `${compactCount(projection.day)}D · ${compactCount(projection.month)}M`;
    const rating = compactRating(projection.month);
    const ride = projection.lastRide;
    const last = ride === null
      ? 'NO RIDES'
      : `${ride.rideId} · ${ride.state ?? 'unknown'}`;
    const values = { period: periodText, revenue, rides, rating, lastRide: last };
    for (const [key, value] of Object.entries(values)) {
      const ref = chipRefs.get(key);
      if (!ref || ref.last === value) continue;
      ref.last = value;
      ref.value.textContent = value;
    }
  }

  const stats = {
    reads: 0,
    renders: 0,
    writes: 0,
    skippedClosed: 0,
    skippedThrottled: 0,
    skippedUnchanged: 0,
    invalidTicks: 0,
    readFailures: 0,
    listeners: 0,
    historyScans: 0,
    ledgerScans: 0,
    lastTick: null,
  };

  function resolveActive() {
    if (disposed) return false;
    if (isActiveGetter) return Boolean(isActiveGetter());
    return activeState !== false;
  }

  function setHidden(hidden) {
    if (lastHidden === hidden) return false;
    lastHidden = hidden;
    element.hidden = hidden;
    element.setAttribute('aria-hidden', hidden ? 'true' : 'false');
    return true;
  }

  function invalidTick(tick) {
    stats.invalidTicks += 1;
    return deepFreeze({
      code: ECONOMY_HUD_CODES.INVALID_TICK,
      reads: 0,
      renders: 0,
      writes: 0,
      changedLines: [],
      tick: validTick(tick) ? tick : null,
      historyScans: 0,
      ledgerScans: 0,
    });
  }

  function update(tickInput) {
    if (disposed) {
      return deepFreeze({
        code: ECONOMY_HUD_CODES.SKIPPED_CLOSED,
        reason: 'DISPOSED',
        reads: 0,
        renders: 0,
        writes: 0,
        changedLines: [],
        historyScans: 0,
        ledgerScans: 0,
      });
    }
    const tick = tickInput === undefined && getTick ? getTick() : tickInput;
    if (!validTick(tick)) return invalidTick(tick);
    if (!resolveActive()) {
      stats.skippedClosed += 1;
      setHidden(true);
      return deepFreeze({
        code: ECONOMY_HUD_CODES.SKIPPED_CLOSED,
        reason: 'INACTIVE',
        reads: 0,
        renders: 0,
        writes: 0,
        changedLines: [],
        tick,
        historyScans: 0,
        ledgerScans: 0,
      });
    }
    if (lastTick !== null) {
      if (tick < lastTick) return invalidTick(tick);
      if (tick - lastTick < ECONOMY_HUD_REFRESH_TICKS) {
        stats.skippedThrottled += 1;
        return deepFreeze({
          code: ECONOMY_HUD_CODES.SKIPPED_THROTTLED,
          reads: 0,
          renders: 0,
          writes: 0,
          changedLines: [],
          tick,
          historyScans: 0,
          ledgerScans: 0,
        });
      }
    }
    lastTick = tick;
    stats.lastTick = tick;
    stats.reads += 1;
    let projection;
    try {
      projection = readFn(tick);
    } catch (error) {
      stats.readFailures += 1;
      return deepFreeze({
        code: ECONOMY_HUD_CODES.READ_FAILED,
        reads: 1,
        renders: 0,
        writes: 0,
        changedLines: [],
        tick,
        reason: typeof error?.reason === 'string' ? error.reason : null,
        message: typeof error?.message === 'string' ? error.message : String(error),
        historyScans: 0,
        ledgerScans: 0,
      });
    }
    if (!projection || projection.ok === false || !projection.lines) {
      stats.readFailures += 1;
      return deepFreeze({
        code: ECONOMY_HUD_CODES.READ_FAILED,
        reads: 1,
        renders: 0,
        writes: 0,
        changedLines: [],
        tick,
        reason: typeof projection?.reason === 'string' ? projection.reason : null,
        message: typeof projection?.message === 'string' ? projection.message : 'Economy HUD projection unavailable',
        historyScans: 0,
        ledgerScans: 0,
      });
    }
    const changed = [];
    for (const key of ECONOMY_HUD_LINE_KEYS) {
      const next = typeof projection.lines[key] === 'string' ? projection.lines[key] : String(projection.lines[key] ?? '');
      if (lineValues.get(key) !== next) {
        lineValues.set(key, next);
        const lineElement = lineElements.get(key);
        if (lineElement) lineElement.textContent = next;
        changed.push(key);
      }
    }
    updateChipsFromProjection(projection);
    const unhidden = setHidden(false);
    stats.writes += changed.length;
    if (changed.length > 0) stats.renders += 1;
    const code = changed.length > 0 || unhidden
      ? ECONOMY_HUD_CODES.UPDATED
      : ECONOMY_HUD_CODES.SKIPPED_UNCHANGED;
    if (code === ECONOMY_HUD_CODES.SKIPPED_UNCHANGED) stats.skippedUnchanged += 1;
    return deepFreeze({
      code,
      reads: 1,
      renders: changed.length > 0 || unhidden ? 1 : 0,
      writes: changed.length,
      changedLines: changed,
      tick,
      projection,
      historyScans: 0,
      ledgerScans: 0,
      xpWrites: 0,
    });
  }

  function statsSnapshot() {
    return deepFreeze({
      version: ECONOMY_HUD_VERSION,
      id,
      active: resolveActive(),
      disposed,
      lastTick,
      listeners: 0,
      historyScans: 0,
      ledgerScans: 0,
      xpWrites: 0,
      ...stats,
    });
  }

  function dispose() {
    if (disposed) return deepFreeze({ ok: true, code: 'ALREADY_DISPOSED', id });
    disposed = true;
    if (element.parentNode && typeof element.parentNode.removeChild === 'function') {
      element.parentNode.removeChild(element);
    }
    return deepFreeze({ ok: true, code: 'DISPOSED', id });
  }

  const hud = {
    version: ECONOMY_HUD_VERSION,
    id,
    element,
    update,
    setActive(value) {
      activeState = Boolean(value);
      return activeState;
    },
    isActive: resolveActive,
    lineText(key) {
      return lineValues.has(key) ? lineValues.get(key) : null;
    },
    lines() {
      return Object.freeze(Object.fromEntries([...lineValues.entries()]));
    },
    stats: statsSnapshot,
    dispose,
  };
  return Object.freeze(hud);
}
