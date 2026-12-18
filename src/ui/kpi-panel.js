/**
 * KPI history panel (PBI 348): pure projections, read service and accessible
 * read-only dialog over the real incremental KPI store read models.
 *
 * Responsibility: project `kpi.readModel({ months, days, tick })` into simulated
 * month/day history, exact weighted averages (`ratingSum / reviewCount`, never
 * averages of averages), explicit NO_DATA vs real 0 SDA and NO_REVIEWS,
 * PARTIAL current-month markers with a separate projection bar, accessible
 * charts/tables/tooltips, visual-only downsampling (default 60, max 90) and
 * projection thresholds/reasons from the real KPI read model.
 * Invariants: no ledger/store/clock/renderer is owned here; no history scans
 * (`historyScans: 0`), no XP writes, no global window/document listeners; closed
 * panel `refresh()`/`update()` return SKIPPED_CLOSED with zero reads/renders;
 * while open the panel host throttles refreshes to at most 10 Hz (12 fixed ticks
 * at 120 Hz); Escape/focus/pause policy stays with the PBI 336 host.
 * Contract: constants/codes, formatters, `buildKpiHistoryProjection(readModel,
 * options)` (alias `projectKpiReadModel`), `downsampleVisualDays(days, options)`,
 * `createKpiUiService({ kpi, getTick?, defaultMonths?, visualPoints? })`,
 * `createKpiPanel({ host, service, triggerParent?, parent?, id? })`.
 */
import { aggregateBuckets } from '../sim/kpi.js';

export const KPI_PANEL_VERSION = '348-kpi-panel-v1';
export const KPI_PANEL_ID = 'kpi';
export const KPI_PANEL_HOTKEY = 'K';
export const KPI_UI_TICK_HZ = 120;
export const KPI_UI_REFRESH_HZ = 10;
export const KPI_UI_REFRESH_TICKS = 12;
export const KPI_PANEL_DEFAULT_MONTH_WINDOW = 12;
export const KPI_PANEL_MAX_MONTH_WINDOW = 24;
export const KPI_PANEL_DEFAULT_DAY_WINDOW = 90;
export const KPI_PANEL_DEFAULT_VISUAL_POINTS = 60;
export const KPI_PANEL_MAX_VISUAL_POINTS = 90;
export const KPI_PANEL_PROJECTION_MIN_RIDES = 10;
export const KPI_PANEL_PROJECTION_MIN_EXPOSURE_SECONDS = 300;
export const KPI_PANEL_PROJECTION_MIN_EXPOSURE_TICKS = 36_000;

export const KPI_UI_CODES = Object.freeze({
  REFRESHED: 'REFRESHED',
  SKIPPED_UNCHANGED: 'SKIPPED_UNCHANGED',
  SKIPPED_THROTTLED: 'SKIPPED_THROTTLED',
  SKIPPED_CLOSED: 'SKIPPED_CLOSED',
  INVALID_TICK: 'INVALID_TICK',
  READ_FAILED: 'READ_FAILED',
  INVALID_READ_MODEL: 'INVALID_READ_MODEL',
});

export const KPI_PANEL_LABELS = Object.freeze({
  TITLE: 'KPI history',
  DESCRIPTION: 'Read-only simulated month and day KPIs from the incremental KPI read model: monthly revenue, average customer rating, daily completed rides and reviews, 0-5 rating histogram, daily mean and the separate monthly projection.',
  TRIGGER: 'KPIs',
  MONTHLY_REVENUE: 'Monthly revenue',
  AVERAGE_RATING: 'Average rating',
  COMPLETED_RIDES_PER_DAY: 'Completed rides per day',
  REVIEWS_PER_DAY: 'Reviews per day',
  RATING_HISTOGRAM: 'Rating histogram (0–5)',
  DAILY_MEAN: 'Daily mean rating',
});

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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
  for (const key of Object.keys(value)) out[key] = cloneFreeze(value[key], seen);
  seen.delete(value);
  return Object.freeze(out);
}

function validTick(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function intOrNull(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function normalizeMonthWindow(value, fallback = KPI_PANEL_DEFAULT_MONTH_WINDOW) {
  if (!Number.isSafeInteger(value)) return fallback;
  if (value < 1) return 1;
  if (value > KPI_PANEL_MAX_MONTH_WINDOW) return KPI_PANEL_MAX_MONTH_WINDOW;
  return value;
}

export function normalizeVisualPoints(value, fallback = KPI_PANEL_DEFAULT_VISUAL_POINTS) {
  if (!Number.isSafeInteger(value)) return fallback;
  if (value < 1) return 1;
  if (value > KPI_PANEL_MAX_VISUAL_POINTS) return KPI_PANEL_MAX_VISUAL_POINTS;
  return value;
}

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

export function formatMeanRating(ratingSum, reviewCount, options = {}) {
  const state = options && typeof options === 'object' ? options.state : null;
  const reason = options && typeof options === 'object' ? options.reason : null;
  if (state === 'NO_DATA' || reason === 'NO_DATA') return 'no data';
  const count = intOrNull(reviewCount);
  const sum = intOrNull(ratingSum);
  if (count === null || count <= 0) {
    return reason === 'NO_REVIEWS' || count === 0 ? 'NO_REVIEWS' : 'n/a';
  }
  if (sum === null) return 'n/a';
  const mean = sum / count;
  const text = Number.isInteger(mean) ? String(mean) : String(Number(mean.toFixed(4)));
  return `${text} (ratingSum ${sum} / reviewCount ${count})`;
}

function periodMetadata(entry, kind) {
  return {
    periodId: typeof entry.periodId === 'string' ? entry.periodId : null,
    kind,
    state: entry.state === 'AVAILABLE' ? 'AVAILABLE' : 'NO_DATA',
    hasData: entry.state === 'AVAILABLE',
    periodIndex: intOrNull(entry.periodIndex),
    epochIndex: intOrNull(entry.epochIndex),
    monthIndex: intOrNull(entry.monthIndex),
    dayIndex: intOrNull(entry.dayIndex),
    month: intOrNull(entry.month),
    monthNumber: intOrNull(entry.monthNumber),
    day: intOrNull(entry.day),
    dayOfMonth: intOrNull(entry.dayOfMonth),
    dayNumber: intOrNull(entry.dayNumber),
    startTick: intOrNull(entry.startTick),
    endTick: intOrNull(entry.endTick),
    reportTick: intOrNull(entry.reportTick),
    completeness: typeof entry.completeness === 'string' ? entry.completeness : null,
    partial: entry.completeness === 'PARTIAL' || entry.partial === true,
    partialNoteCode: (entry.completeness === 'PARTIAL' || entry.partial === true)
      ? (typeof entry.partialNoteCode === 'string' ? entry.partialNoteCode : 'PARTIAL_MONTH_OBSERVED_ONLY')
      : null,
    observedTicks: intOrNull(entry.observedTicks),
    observedSeconds: finiteOrNull(entry.observedSeconds),
    observedDays: finiteOrNull(entry.observedDays),
  };
}

function projectPeriodEntry(entry, kind) {
  const meta = periodMetadata(entry, kind);
  const labelBase = kind === 'MONTH'
    ? `Simulated month ${meta.monthNumber ?? meta.month ?? '?'}`
    : `Simulated day ${meta.dayNumber ?? '?'} (day ${meta.dayOfMonth ?? meta.day ?? '?'} of simulated month ${meta.monthNumber ?? meta.month ?? '?'})`;
  const partialNote = meta.partial
    ? 'PARTIAL — current simulated month observed so far; not comparable as a full month.'
    : null;
  if (!meta.hasData) {
    return cloneFreeze({
      ...meta,
      label: labelBase,
      reviewCount: null,
      ratingSum: null,
      ratingHistogram: null,
      meanRating: null,
      ratingState: 'UNAVAILABLE',
      ratingReason: 'NO_DATA',
      revenueMinorUnits: null,
      completedRides: null,
      failedRides: null,
      cancelledRides: null,
      terminalRides: null,
      exposureTicks: null,
      exposureSeconds: null,
      exposureState: 'NO_DATA',
      exposureReason: 'NO_DATA',
      exposureUncertifiedTicks: null,
      exposureUncertifiedSeconds: null,
      exposureUncertifiedCount: null,
      eventCount: 0,
      profileActivationMarkerCount: 0,
      controlIntervalCount: 0,
      exactPoints: 1,
      coveredDays: 1,
      partialNote,
      note: 'no data',
      display: {
        state: 'no data',
        revenue: 'no data',
        completedRides: 'no data',
        failedRides: 'no data',
        cancelledRides: 'no data',
        terminalRides: 'no data',
        reviewCount: 'no data',
        meanRating: 'no data',
        ratingState: 'NO_DATA',
        ratingReason: 'NO_DATA',
        exposure: 'no data',
        completeness: meta.partial ? 'PARTIAL' : 'NO_DATA',
        note: partialNote || 'no data',
      },
    });
  }
  const reviewCount = intOrNull(entry.reviewCount) ?? 0;
  const ratingSum = intOrNull(entry.ratingSum) ?? 0;
  const hasReviews = reviewCount > 0;
  const meanRating = hasReviews ? ratingSum / reviewCount : null;
  const ratingHistogram = Array.isArray(entry.ratingHistogram)
    ? Object.freeze(entry.ratingHistogram.slice(0, 6).map((value) => (Number.isFinite(value) ? value : 0)))
    : Object.freeze([0, 0, 0, 0, 0, 0]);
  const ratingState = hasReviews ? 'AVAILABLE' : 'UNAVAILABLE';
  const ratingReason = hasReviews ? null : 'NO_REVIEWS';
  const revenueMinorUnits = intOrNull(entry.revenueMinorUnits) ?? 0;
  const completedRides = intOrNull(entry.completedRides) ?? 0;
  const failedRides = intOrNull(entry.failedRides) ?? 0;
  const cancelledRides = intOrNull(entry.cancelledRides) ?? 0;
  const terminalRides = intOrNull(entry.terminalRides) ?? (completedRides + failedRides + cancelledRides);
  const exposureState = typeof entry.exposureState === 'string' ? entry.exposureState : null;
  const exposureReason = typeof entry.exposureReason === 'string' ? entry.exposureReason : null;
  const exposureSeconds = finiteOrNull(entry.exposureSeconds);
  return cloneFreeze({
    ...meta,
    label: labelBase,
    revenueMinorUnits,
    completedRides,
    failedRides,
    cancelledRides,
    terminalRides,
    reviewCount,
    ratingSum,
    ratingHistogram,
    meanRating,
    ratingState,
    ratingReason,
    exposureTicks: intOrNull(entry.exposureTicks),
    exposureSeconds,
    exposureState,
    exposureReason,
    exposureUncertifiedTicks: intOrNull(entry.exposureUncertifiedTicks),
    exposureUncertifiedSeconds: finiteOrNull(entry.exposureUncertifiedSeconds),
    exposureUncertifiedCount: intOrNull(entry.exposureUncertifiedCount),
    service: isPlainObject(entry.service) ? cloneFreeze(entry.service) : null,
    eventCount: intOrNull(entry.eventCount) ?? 0,
    profileActivationMarkerCount: Array.isArray(entry.profileActivationMarkers)
      ? entry.profileActivationMarkers.length
      : 0,
    controlIntervalCount: Array.isArray(entry.controlIntervals) ? entry.controlIntervals.length : 0,
    exactPoints: 1,
    coveredDays: 1,
    partialNote,
    note: partialNote || (hasReviews ? null : 'NO_REVIEWS'),
    display: {
      state: meta.partial ? 'PARTIAL' : 'AVAILABLE',
      revenue: formatMinorUnitsSda(revenueMinorUnits),
      completedRides: String(completedRides),
      failedRides: String(failedRides),
      cancelledRides: String(cancelledRides),
      terminalRides: String(terminalRides),
      reviewCount: String(reviewCount),
      meanRating: formatMeanRating(ratingSum, reviewCount, { reason: ratingReason }),
      ratingState,
      ratingReason,
      exposure: exposureState === 'NOT_CERTIFIED'
        ? `NOT_CERTIFIED (${exposureSeconds ?? 0} s certified)`
        : exposureState === 'CERTIFIED'
          ? `${exposureSeconds ?? 0} s CERTIFIED`
          : exposureState ?? 'no data',
      completeness: meta.partial ? 'PARTIAL' : 'COMPLETE',
      note: partialNote || (hasReviews ? '' : 'NO_REVIEWS'),
    },
  });
}

/**
 * Pure visual-only downsampling of exact daily points. Contiguous elapsed days
 * are grouped into at most `maxVisualPoints` (default 60, hard max 90) visual
 * points; each grouped point keeps exact summed integers, exact histogram,
 * `exactPoints` = covered day count and the single exact mean
 * `ratingSum / reviewCount`. Exact daily entries stay untouched elsewhere.
 */
export function downsampleVisualDays(daysInput, options = {}) {
  const list = Array.isArray(daysInput) ? daysInput : [];
  const maxPoints = normalizeVisualPoints(options.maxVisualPoints);
  if (list.length === 0) {
    return cloneFreeze({
      maxVisualPoints: maxPoints,
      defaultVisualPoints: KPI_PANEL_DEFAULT_VISUAL_POINTS,
      hardMaxVisualPoints: KPI_PANEL_MAX_VISUAL_POINTS,
      downsampled: false,
      exactPointCount: 0,
      points: [],
    });
  }
  const groupCount = Math.min(list.length, maxPoints);
  const points = [];
  for (let index = 0; index < groupCount; index += 1) {
    const start = Math.floor((index * list.length) / groupCount);
    const end = Math.floor(((index + 1) * list.length) / groupCount);
    const group = list.slice(start, end);
    if (group.length === 0) continue;
    const first = group[0];
    const last = group[group.length - 1];
    const sums = {
      revenueMinorUnits: 0,
      completedRides: 0,
      failedRides: 0,
      cancelledRides: 0,
      terminalRides: 0,
      reviewCount: 0,
      ratingSum: 0,
      exposureTicks: 0,
      exposureSeconds: 0,
    };
    const histogram = [0, 0, 0, 0, 0, 0];
    let availableDays = 0;
    let noDataDays = 0;
    for (const entry of group) {
      if (!entry || entry.state === 'NO_DATA') {
        noDataDays += 1;
        continue;
      }
      availableDays += 1;
      sums.revenueMinorUnits += intOrNull(entry.revenueMinorUnits) ?? 0;
      sums.completedRides += intOrNull(entry.completedRides) ?? 0;
      sums.failedRides += intOrNull(entry.failedRides) ?? 0;
      sums.cancelledRides += intOrNull(entry.cancelledRides) ?? 0;
      sums.terminalRides += intOrNull(entry.terminalRides) ?? 0;
      sums.reviewCount += intOrNull(entry.reviewCount) ?? 0;
      sums.ratingSum += intOrNull(entry.ratingSum) ?? 0;
      sums.exposureTicks += intOrNull(entry.exposureTicks) ?? 0;
      sums.exposureSeconds += finiteOrNull(entry.exposureSeconds) ?? 0;
      if (Array.isArray(entry.ratingHistogram)) {
        for (let rating = 0; rating <= 5; rating += 1) {
          histogram[rating] += intOrNull(entry.ratingHistogram[rating]) ?? 0;
        }
      }
    }
    const hasData = availableDays > 0;
    const meanRating = hasData && sums.reviewCount > 0 ? sums.ratingSum / sums.reviewCount : null;
    const ratingState = hasData && sums.reviewCount > 0
      ? 'AVAILABLE'
      : (hasData ? 'UNAVAILABLE' : 'UNAVAILABLE');
    const ratingReason = hasData
      ? (sums.reviewCount > 0 ? null : 'NO_REVIEWS')
      : 'NO_DATA';
    const firstNumber = intOrNull(first.dayNumber);
    const lastNumber = intOrNull(last.dayNumber);
    const label = group.length === 1 || firstNumber === null || lastNumber === null
      ? (group.length === 1 ? `Day ${firstNumber ?? '?'}` : `Days ${firstNumber ?? '?'}–${lastNumber ?? '?'}`)
      : `Days ${firstNumber}–${lastNumber}`;
    points.push(cloneFreeze({
      groupIndex: index,
      label,
      firstDayNumber: firstNumber,
      lastDayNumber: lastNumber,
      startTick: intOrNull(first.startTick),
      endTick: intOrNull(last.endTick),
      periodId: group.length === 1 ? first.periodId ?? null : null,
      exactPoints: group.length,
      coveredDays: group.length,
      availableDays,
      noDataDays,
      state: hasData ? 'AVAILABLE' : 'NO_DATA',
      hasData,
      revenueMinorUnits: hasData ? sums.revenueMinorUnits : null,
      completedRides: hasData ? sums.completedRides : null,
      failedRides: hasData ? sums.failedRides : null,
      cancelledRides: hasData ? sums.cancelledRides : null,
      terminalRides: hasData ? sums.terminalRides : null,
      reviewCount: hasData ? sums.reviewCount : null,
      ratingSum: hasData ? sums.ratingSum : null,
      ratingHistogram: hasData ? histogram : null,
      exposureTicks: hasData ? sums.exposureTicks : null,
      exposureSeconds: hasData ? sums.exposureSeconds : null,
      meanRating,
      ratingState,
      ratingReason,
      display: {
        state: hasData ? 'AVAILABLE' : 'NO_DATA',
        completedRides: hasData ? String(sums.completedRides) : 'no data',
        reviews: hasData ? String(sums.reviewCount) : 'no data',
        meanRating: hasData
          ? formatMeanRating(sums.ratingSum, sums.reviewCount, { reason: ratingReason })
          : 'no data',
        revenue: hasData ? formatMinorUnitsSda(sums.revenueMinorUnits) : 'no data',
      },
    }));
  }
  return cloneFreeze({
    maxVisualPoints: maxPoints,
    defaultVisualPoints: KPI_PANEL_DEFAULT_VISUAL_POINTS,
    hardMaxVisualPoints: KPI_PANEL_MAX_VISUAL_POINTS,
    downsampled: list.length > maxPoints,
    exactPointCount: list.length,
    points,
  });
}

function pointTooltip(chartTitle, point, extra = {}) {
  const parts = [
    `${chartTitle}`,
    point.label,
    `state ${point.state ?? 'NO_DATA'}`,
    `exact points ${point.exactPoints ?? 1}`,
  ];
  if (point.display !== undefined) parts.push(`value ${typeof point.display === 'string' ? point.display : point.value ?? 'no data'}`);
  if (point.ratingState) parts.push(`rating state ${point.ratingState}${point.ratingReason ? ` (${point.ratingReason})` : ''}`);
  if (point.note) parts.push(point.note);
  if (extra.periodId) parts.push(`period ${extra.periodId}`);
  if (point.coveredDays !== undefined) parts.push(`covered days ${point.coveredDays}`);
  return parts.join(' · ');
}

function projectionSummary(rawProjection, currentMonth, monthTotals) {
  const fallbackThresholds = {
    minTerminalRides: KPI_PANEL_PROJECTION_MIN_RIDES,
    minExposureSeconds: KPI_PANEL_PROJECTION_MIN_EXPOSURE_SECONDS,
    minExposureTicks: KPI_PANEL_PROJECTION_MIN_EXPOSURE_TICKS,
    roundingMode: 'HALF_UP',
  };
  const raw = isPlainObject(rawProjection) ? rawProjection : {};
  const state = raw.state === 'AVAILABLE' ? 'AVAILABLE' : 'INSUFFICIENT_DATA';
  let reasons = Array.isArray(raw.reasons)
    ? raw.reasons.filter((reason) => typeof reason === 'string')
    : (typeof raw.reason === 'string' ? [raw.reason] : []);
  if (state !== 'AVAILABLE' && reasons.length === 0) reasons = ['NO_MONTH'];
  const thresholds = isPlainObject(raw.thresholds)
    ? cloneFreeze({ ...fallbackThresholds, ...raw.thresholds })
    : cloneFreeze(fallbackThresholds);
  const realizedState = typeof raw.realizedRevenueState === 'string'
    ? raw.realizedRevenueState
    : (currentMonth?.state ?? 'NO_DATA');
  const realizedMinor = intOrNull(raw.realizedRevenueMinorUnits)
    ?? (currentMonth?.hasData ? currentMonth.revenueMinorUnits : null);
  const projectedMinor = state === 'AVAILABLE'
    ? intOrNull(raw.projectedMonthlyRevenueMinorUnits)
    : null;
  const partial = raw.partial === true || currentMonth?.partial === true;
  const partialNoteCode = typeof raw.partialNoteCode === 'string'
    ? raw.partialNoteCode
    : (partial ? 'PARTIAL_MONTH_OBSERVED_ONLY' : null);
  const missing = Array.isArray(raw.missing) ? cloneFreeze(raw.missing) : Object.freeze([]);
  const observed = isPlainObject(raw.observed) ? cloneFreeze(raw.observed) : cloneFreeze({
    terminalRides: 0,
    completedRides: 0,
    failedRides: 0,
    cancelledRides: 0,
    exposureTicks: 0,
    exposureSeconds: 0,
  });
  const projectedDisplay = state === 'AVAILABLE'
    ? formatMinorUnitsSda(projectedMinor)
    : `INSUFFICIENT_DATA [${reasons.join(', ')}]`;
  const realizedDisplay = realizedState === 'NO_DATA'
    ? 'no data'
    : formatMinorUnitsSda(realizedMinor);
  return cloneFreeze({
    state,
    reason: typeof raw.reason === 'string' ? raw.reason : (reasons[0] ?? null),
    reasons,
    thresholds,
    partial,
    comparableAsFullMonth: state === 'AVAILABLE' ? raw.comparableAsFullMonth === true && !partial : false,
    partialNoteCode,
    observed,
    missing,
    observedTicks: intOrNull(raw.observedTicks),
    observedSeconds: finiteOrNull(raw.observedSeconds),
    observedDays: finiteOrNull(raw.observedDays),
    monthTicks: intOrNull(raw.monthTicks),
    monthSeconds: finiteOrNull(raw.monthSeconds),
    monthDays: intOrNull(raw.monthDays),
    realizedRevenueState: realizedState,
    realizedRevenueMinorUnits: realizedMinor,
    realizedRevenueDisplay: realizedDisplay,
    projectedMonthlyRevenueState: state,
    projectedMonthlyRevenueMinorUnits: projectedMinor,
    projectedDisplay,
    replacesRealizedRevenue: false,
    separateFromRealized: true,
    formula: typeof raw.formula === 'string' ? raw.formula : 'realizedRevenue * monthTicks / observedTicks',
    note: state === 'AVAILABLE'
      ? `Projected simulated month ${formatMinorUnitsSda(projectedMinor)} — shown separately and never replacing realized ${realizedDisplay}.`
      : `INSUFFICIENT_DATA [${reasons.join(', ')}] — minimum ${thresholds.minTerminalRides} terminal rides and ${thresholds.minExposureSeconds} s exposure; realized ${realizedDisplay} is unchanged.`,
  });
}

/**
 * Pure KPI history projection over a real `kpi.readModel` result. All values
 * are copied from the read model; grouped day sums use exact integer addition
 * and mean ratings divide ratingSum by reviewCount once.
 */
export function buildKpiHistoryProjection(readModel, options = {}) {
  if (!isPlainObject(readModel)) {
    return cloneFreeze({
      ok: false,
      version: KPI_PANEL_VERSION,
      kind: 'KPI_HISTORY_PROJECTION',
      code: KPI_UI_CODES.INVALID_READ_MODEL,
      reason: KPI_UI_CODES.INVALID_READ_MODEL,
      historyScans: 0,
      xpWrites: 0,
    });
  }
  const opts = isPlainObject(options) ? options : {};
  const tick = validTick(opts.tick) ? opts.tick : (validTick(readModel.tick) ? readModel.tick : 0);
  const windowMonthsRequested = normalizeMonthWindow(
    opts.windowMonths ?? opts.months ?? readModel.monthWindow?.window ?? KPI_PANEL_DEFAULT_MONTH_WINDOW,
  );
  const maxVisualPoints = normalizeVisualPoints(opts.maxVisualPoints ?? opts.visualPoints);
  const rawMonths = Array.isArray(readModel.months) ? readModel.months : [];
  const rawDays = Array.isArray(readModel.days) ? readModel.days : [];
  // Never invent future/past slots: use only elapsed/retained entries returned
  // by the KPI read model, bounded by the selected window (max 24 months).
  const boundedMonths = rawMonths.slice(-windowMonthsRequested);
  const boundedDays = rawDays.slice();
  const months = boundedMonths.map((entry) => projectPeriodEntry(entry, 'MONTH'));
  const days = boundedDays.map((entry) => projectPeriodEntry(entry, 'DAY'));
  const currentMonth = months.length > 0 ? months[months.length - 1] : null;
  const currentDay = days.length > 0 ? days[days.length - 1] : null;

  const monthTotals = readModel.monthTotals && windowMonthsRequested === readModel.monthWindow?.window
    ? cloneFreeze(readModel.monthTotals)
    : aggregateBuckets(boundedMonths);
  const dayTotals = readModel.dayTotals && readModel.dayWindow?.window === rawDays.length
    ? cloneFreeze(readModel.dayTotals)
    : aggregateBuckets(boundedDays);
  const projection = projectionSummary(readModel.projection, currentMonth, monthTotals);
  const visualDays = downsampleVisualDays(days, { maxVisualPoints });

  const monthlyRevenueRows = months.map((month) => cloneFreeze({
    id: month.periodId ?? `month-${month.monthNumber ?? month.monthIndex ?? '?'}`,
    rowKey: month.periodId ?? String(month.monthNumber ?? month.monthIndex ?? 'month'),
    label: `Simulated month ${month.monthNumber ?? '?'}`,
    periodId: month.periodId,
    state: month.state,
    hasData: month.hasData,
    completeness: month.display.completeness,
    partial: month.partial,
    partialNoteCode: month.partialNoteCode,
    note: month.note,
    revenueMinorUnits: month.revenueMinorUnits,
    completedRides: month.completedRides,
    failedRides: month.failedRides,
    cancelledRides: month.cancelledRides,
    terminalRides: month.terminalRides,
    reviewCount: month.reviewCount,
    ratingSum: month.ratingSum,
    meanRating: month.meanRating,
    ratingState: month.ratingState,
    ratingReason: month.ratingReason,
    ratingHistogram: month.ratingHistogram,
    exposureSeconds: month.exposureSeconds,
    exposureState: month.exposureState,
    exactPoints: 1,
    coveredDays: 1,
    display: month.display,
  }));

  const monthlyRevenuePoints = monthlyRevenueRows.map((row) => cloneFreeze({
    id: row.id,
    rowKey: row.rowKey,
    label: row.label,
    periodId: row.periodId,
    state: row.state,
    hasData: row.hasData,
    partial: row.partial,
    partialNoteCode: row.partialNoteCode,
    completeness: row.completeness,
    value: row.hasData ? row.revenueMinorUnits : null,
    valueState: row.hasData ? 'AVAILABLE' : 'NO_DATA',
    unit: 'SDA',
    display: row.display.revenue,
    note: row.note,
    exactPoints: 1,
    tooltip: pointTooltip(KPI_PANEL_LABELS.MONTHLY_REVENUE, {
      label: row.label,
      state: row.state,
      exactPoints: 1,
      display: row.display.revenue,
      note: row.note,
    }, { periodId: row.periodId }),
  }));

  const monthlyRevenueTable = {
    id: 'kpi-table-months',
    kind: 'MONTH',
    caption: 'Monthly KPI table — simulated months in the selected window; exact values, NO_DATA shown as no data and real zero as 0 SDA.',
    columns: [
      { key: 'label', label: 'Simulated month' },
      { key: 'state', label: 'State' },
      { key: 'revenue', label: 'Revenue (SDA)' },
      { key: 'completedRides', label: 'Completed rides' },
      { key: 'failedRides', label: 'Failed rides' },
      { key: 'cancelledRides', label: 'Cancelled rides' },
      { key: 'reviewCount', label: 'Reviews' },
      { key: 'meanRating', label: 'Mean rating' },
      { key: 'completeness', label: 'Completeness' },
    ],
    rows: monthlyRevenueRows.map((row) => cloneFreeze({
      rowKey: row.rowKey,
      label: row.label,
      state: row.state,
      revenue: row.display.revenue,
      completedRides: row.display.completedRides,
      failedRides: row.display.failedRides,
      cancelledRides: row.display.cancelledRides,
      reviewCount: row.display.reviewCount,
      meanRating: row.display.meanRating,
      ratingState: row.ratingState,
      ratingReason: row.ratingReason,
      completeness: row.completeness,
      note: row.note,
      partial: row.partial,
      partialNoteCode: row.partialNoteCode,
    })),
  };

  const projectedPoint = projection.state === 'AVAILABLE' && projection.projectedMonthlyRevenueMinorUnits !== null
    ? cloneFreeze({
      id: 'kpi-projection-current-month',
      label: 'Projected current simulated month (separate)',
      state: 'PROJECTION',
      hasData: true,
      value: projection.projectedMonthlyRevenueMinorUnits,
      valueState: 'AVAILABLE',
      unit: 'SDA',
      display: projection.projectedDisplay,
      separate: true,
      replacesRealizedRevenue: false,
      exactPoints: 1,
      periodId: readModel.projection?.monthPeriodId ?? null,
      tooltip: `Projected current simulated month (separate) · ${projection.projectedDisplay} · exceeds thresholds: ${projection.thresholds.minTerminalRides} terminal rides and ${projection.thresholds.minExposureSeconds} s exposure · never replaces realized revenue`,
    })
    : null;

  const averageRatingPoints = months.map((month) => cloneFreeze({
    id: month.periodId ?? `rating-month-${month.monthNumber ?? '?'}`,
    label: `Simulated month ${month.monthNumber ?? '?'}`,
    periodId: month.periodId,
    state: month.ratingState,
    hasData: month.hasData,
    value: month.meanRating,
    ratingSum: month.ratingSum,
    reviewCount: month.reviewCount,
    ratingState: month.ratingState,
    ratingReason: month.ratingReason,
    valueState: month.meanRating !== null ? 'AVAILABLE' : (month.hasData ? 'UNAVAILABLE' : 'NO_DATA'),
    unit: 'rating 0–5',
    display: month.display.meanRating,
    exactPoints: 1,
    tooltip: pointTooltip(KPI_PANEL_LABELS.AVERAGE_RATING, {
      label: `Simulated month ${month.monthNumber ?? '?'}`,
      state: month.state,
      ratingState: month.ratingState,
      ratingReason: month.ratingReason,
      exactPoints: 1,
      display: month.display.meanRating,
    }, { periodId: month.periodId }),
  }));

  const averageRatingTable = {
    id: 'kpi-chart-average-rating-table',
    kind: 'MONTH',
    caption: 'Average customer rating table — exact ratingSum / reviewCount per simulated month; NO_REVIEWS and no data are explicit.',
    columns: [
      { key: 'label', label: 'Simulated month' },
      { key: 'ratingState', label: 'Rating state' },
      { key: 'ratingSum', label: 'ratingSum' },
      { key: 'reviewCount', label: 'reviewCount' },
      { key: 'meanRating', label: 'Mean rating (ratingSum / reviewCount)' },
    ],
    rows: months.map((month) => cloneFreeze({
      rowKey: month.periodId ?? String(month.monthNumber ?? month.monthIndex ?? 'month'),
      label: `Simulated month ${month.monthNumber ?? '?'}`,
      ratingState: month.ratingState,
      ratingReason: month.ratingReason ?? null,
      ratingSum: month.ratingSum === null ? 'no data' : month.ratingSum,
      reviewCount: month.reviewCount === null ? 'no data' : month.reviewCount,
      meanRating: month.display.meanRating,
    })),
  };

  function dailyChartRows(group, valueKey, displayKey) {
    const value = group.state === 'NO_DATA' ? null : group[valueKey];
    const display = group.state === 'NO_DATA' ? 'no data' : String(value ?? 0);
    return {
      id: group.periodId ?? `day-group-${group.groupIndex}`,
      label: group.label,
      state: group.state,
      value,
      display,
      exactPoints: group.exactPoints,
      coveredDays: group.coveredDays,
      availableDays: group.availableDays,
      noDataDays: group.noDataDays,
      firstDayNumber: group.firstDayNumber,
      lastDayNumber: group.lastDayNumber,
      startTick: group.startTick,
      endTick: group.endTick,
      ratingState: group.ratingState,
      ratingReason: group.ratingReason,
      meanRating: group.meanRating,
      ratingSum: group.ratingSum,
      reviewCount: group.reviewCount,
      revenueMinorUnits: group.revenueMinorUnits,
      completedRides: group.completedRides,
      failedRides: group.failedRides,
      cancelledRides: group.cancelledRides,
      ratingHistogram: group.ratingHistogram,
      tooltip: pointTooltip(KPI_PANEL_LABELS[displayKey], {
        label: group.label,
        state: group.state,
        exactPoints: group.exactPoints,
        coveredDays: group.coveredDays,
        display,
        ratingState: group.ratingState,
        ratingReason: group.ratingReason,
      }),
    };
  }

  const completedRidesPoints = visualDays.points.map((group) => cloneFreeze({
    ...dailyChartRows(group, 'completedRides', 'COMPLETED_RIDES_PER_DAY'),
    unit: 'rides',
    valueState: group.state === 'NO_DATA' ? 'NO_DATA' : 'AVAILABLE',
  }));
  const reviewsPerDayPoints = visualDays.points.map((group) => cloneFreeze({
    ...dailyChartRows(group, 'reviewCount', 'REVIEWS_PER_DAY'),
    unit: 'reviews',
    valueState: group.state === 'NO_DATA' ? 'NO_DATA' : 'AVAILABLE',
  }));
  const dailyMeanPoints = visualDays.points.map((group) => cloneFreeze({
    id: group.periodId ? `${group.periodId}-mean` : `daily-mean-group-${group.groupIndex}`,
    label: group.label,
    state: group.state,
    hasData: group.hasData,
    value: group.meanRating,
    ratingSum: group.ratingSum,
    reviewCount: group.reviewCount,
    ratingState: group.ratingState,
    ratingReason: group.ratingReason,
    valueState: group.meanRating !== null ? 'AVAILABLE' : (group.hasData ? 'UNAVAILABLE' : 'NO_DATA'),
    unit: 'rating 0–5',
    display: group.display.meanRating,
    exactPoints: group.exactPoints,
    coveredDays: group.coveredDays,
    tooltip: pointTooltip(KPI_PANEL_LABELS.DAILY_MEAN, {
      label: group.label,
      state: group.state,
      ratingState: group.ratingState,
      ratingReason: group.ratingReason,
      exactPoints: group.exactPoints,
      coveredDays: group.coveredDays,
      display: group.display.meanRating,
    }),
  }));

  const dailyRidesTable = {
    id: 'kpi-table-days',
    kind: 'DAY',
    caption: 'Daily completed-rides table — one row per visual point; grouped rows preserve exact summed rides, covered days (exactPoints) and mean rating.',
    columns: [
      { key: 'label', label: 'Simulated day(s)' },
      { key: 'exactPoints', label: 'exactPoints (covered days)' },
      { key: 'state', label: 'State' },
      { key: 'completedRides', label: 'Completed rides (exact sum)' },
      { key: 'reviewCount', label: 'Reviews (exact sum)' },
      { key: 'meanRating', label: 'Mean rating (ratingSum / reviewCount)' },
    ],
    rows: visualDays.points.map((group) => cloneFreeze({
      rowKey: `day-group-${group.groupIndex}`,
      label: group.label,
      exactPoints: group.exactPoints,
      state: group.state,
      completedRides: group.state === 'NO_DATA' ? 'no data' : String(group.completedRides),
      reviewCount: group.state === 'NO_DATA' ? 'no data' : String(group.reviewCount),
      ratingState: group.ratingState,
      ratingReason: group.ratingReason,
      meanRating: group.display.meanRating,
    })),
  };

  const reviewsTable = {
    id: 'kpi-chart-reviews-per-day-table',
    kind: 'DAY',
    caption: 'Daily reviews table — one row per visual point; exact summed review counts and NO_REVIEWS/unavailable states remain explicit.',
    columns: [
      { key: 'label', label: 'Simulated day(s)' },
      { key: 'exactPoints', label: 'exactPoints (covered days)' },
      { key: 'reviewCount', label: 'Reviews (exact sum)' },
      { key: 'ratingState', label: 'Rating state' },
    ],
    rows: visualDays.points.map((group) => cloneFreeze({
      rowKey: `reviews-day-group-${group.groupIndex}`,
      label: group.label,
      exactPoints: group.exactPoints,
      reviewCount: group.state === 'NO_DATA' ? 'no data' : String(group.reviewCount),
      ratingState: group.ratingState,
      ratingReason: group.ratingReason ?? null,
    })),
  };

  const dailyMeanTable = {
    id: 'kpi-chart-daily-mean-table',
    kind: 'DAY',
    caption: 'Daily mean rating table — one row per visual point; mean is exact ratingSum / reviewCount, never averaged from daily means.',
    columns: [
      { key: 'label', label: 'Simulated day(s)' },
      { key: 'exactPoints', label: 'exactPoints (covered days)' },
      { key: 'ratingSum', label: 'ratingSum (exact)' },
      { key: 'reviewCount', label: 'reviewCount (exact)' },
      { key: 'meanRating', label: 'Mean rating' },
    ],
    rows: visualDays.points.map((group) => cloneFreeze({
      rowKey: `mean-day-group-${group.groupIndex}`,
      label: group.label,
      exactPoints: group.exactPoints,
      ratingSum: group.state === 'NO_DATA' ? 'no data' : String(group.ratingSum),
      reviewCount: group.state === 'NO_DATA' ? 'no data' : String(group.reviewCount),
      ratingState: group.ratingState,
      ratingReason: group.ratingReason ?? null,
      meanRating: group.display.meanRating,
    })),
  };

  const histogramAvailable = monthTotals.state === 'AVAILABLE';
  const histogramArray = histogramAvailable && Array.isArray(monthTotals.ratingHistogram)
    ? monthTotals.ratingHistogram.slice(0, 6)
    : null;
  const histogramTotal = histogramAvailable ? intOrNull(monthTotals.reviewCount) ?? 0 : 0;
  const histogramPoints = [];
  const histogramRows = [];
  for (let rating = 0; rating <= 5; rating += 1) {
    const count = histogramArray ? intOrNull(histogramArray[rating]) ?? 0 : null;
    const display = count === null ? 'no data' : String(count);
    const share = count !== null && histogramTotal > 0 ? count / histogramTotal : null;
    histogramPoints.push(cloneFreeze({
      id: `rating-${rating}`,
      label: `Rating ${rating}`,
      rating,
      state: count === null ? 'NO_DATA' : 'AVAILABLE',
      value: count,
      display,
      share,
      exactPoints: 1,
      tooltip: `Rating histogram ${rating} · count ${display}${share !== null ? ` · share ${(share * 100).toFixed(1)}%` : ''} · ratingState ${monthTotals.ratingState ?? 'NO_DATA'}${monthTotals.ratingUnavailableReason ? ` (${monthTotals.ratingUnavailableReason})` : ''}`,
    }));
    histogramRows.push(cloneFreeze({
      rowKey: `rating-${rating}`,
      label: `Rating ${rating}`,
      rating,
      count: display,
      share: share === null ? 'n/a' : `${(share * 100).toFixed(1)}%`,
      meanState: monthTotals.ratingState ?? 'NO_DATA',
      ratingReason: monthTotals.ratingUnavailableReason ?? monthTotals.ratingReason ?? null,
    }));
  }
  const histogramTable = {
    id: 'kpi-table-histogram',
    kind: 'HISTOGRAM',
    caption: 'Rating histogram table — six exact rows for ratings 0–5 summed over the selected simulated months.',
    columns: [
      { key: 'label', label: 'Rating' },
      { key: 'count', label: 'Reviews (exact count)' },
      { key: 'share', label: 'Share' },
      { key: 'meanState', label: 'Aggregate rating state' },
    ],
    rows: histogramRows,
  };

  const exactDaysTable = {
    id: 'kpi-table-days-exact',
    kind: 'DAY_EXACT',
    caption: 'Exact simulated-day table — every elapsed/retained day from the KPI read model, exact sums and explicit NO_DATA/NO_REVIEWS.',
    columns: [
      { key: 'label', label: 'Simulated day' },
      { key: 'state', label: 'State' },
      { key: 'completedRides', label: 'Completed rides' },
      { key: 'reviews', label: 'Reviews' },
      { key: 'meanRating', label: 'Mean rating' },
      { key: 'revenue', label: 'Revenue (SDA)' },
    ],
    rows: days.map((day) => cloneFreeze({
      rowKey: day.periodId ?? `day-${day.dayNumber ?? day.dayIndex ?? '?'}`,
      label: day.label,
      state: day.state,
      completedRides: day.display.completedRides,
      reviews: day.display.reviewCount,
      meanRating: day.display.meanRating,
      revenue: day.display.revenue,
    })),
  };

  const charts = {
    monthlyRevenue: {
      id: 'monthly-revenue',
      title: KPI_PANEL_LABELS.MONTHLY_REVENUE,
      period: 'Simulated months',
      periodKind: 'MONTH',
      unit: 'SDA',
      observationCount: monthlyRevenueRows.filter((row) => row.hasData).length,
      observationLabel: 'simulated months with data',
      exactPointCount: monthlyRevenueRows.length,
      pointCount: monthlyRevenuePoints.length,
      maxVisualPoints,
      downsampled: false,
      points: monthlyRevenuePoints,
      projectionPoint: projectedPoint,
      table: monthlyRevenueTable,
      tableId: monthlyRevenueTable.id,
    },
    averageRating: {
      id: 'average-rating',
      title: KPI_PANEL_LABELS.AVERAGE_RATING,
      period: 'Simulated months',
      periodKind: 'MONTH',
      unit: 'rating 0–5',
      observationCount: histogramAvailable ? histogramTotal : 0,
      observationLabel: 'reviews in selected simulated months',
      exactPointCount: averageRatingPoints.length,
      pointCount: averageRatingPoints.length,
      maxVisualPoints,
      downsampled: false,
      points: averageRatingPoints,
      table: averageRatingTable,
      tableId: averageRatingTable.id,
    },
    completedRidesPerDay: {
      id: 'completed-rides-per-day',
      title: KPI_PANEL_LABELS.COMPLETED_RIDES_PER_DAY,
      period: 'Simulated days',
      periodKind: 'DAY',
      unit: 'rides',
      observationCount: days.filter((day) => day.hasData).length,
      observationLabel: 'exact simulated days with data',
      exactPointCount: days.length,
      pointCount: completedRidesPoints.length,
      maxVisualPoints,
      downsampled: visualDays.downsampled,
      points: completedRidesPoints,
      table: dailyRidesTable,
      tableId: dailyRidesTable.id,
    },
    reviewsPerDay: {
      id: 'reviews-per-day',
      title: KPI_PANEL_LABELS.REVIEWS_PER_DAY,
      period: 'Simulated days',
      periodKind: 'DAY',
      unit: 'reviews',
      observationCount: histogramAvailable ? histogramTotal : 0,
      observationLabel: 'reviews in the daily window',
      exactPointCount: days.length,
      pointCount: reviewsPerDayPoints.length,
      maxVisualPoints,
      downsampled: visualDays.downsampled,
      points: reviewsPerDayPoints,
      table: reviewsTable,
      tableId: reviewsTable.id,
    },
    ratingHistogram: {
      id: 'rating-histogram',
      title: KPI_PANEL_LABELS.RATING_HISTOGRAM,
      period: 'Selected simulated months',
      periodKind: 'HISTOGRAM',
      unit: 'reviews',
      observationCount: histogramTotal,
      observationLabel: 'reviews in selected simulated months',
      exactPointCount: 6,
      pointCount: histogramPoints.length,
      maxVisualPoints,
      downsampled: false,
      points: histogramPoints,
      table: histogramTable,
      tableId: histogramTable.id,
    },
    dailyMean: {
      id: 'daily-mean',
      title: KPI_PANEL_LABELS.DAILY_MEAN,
      period: 'Simulated days',
      periodKind: 'DAY',
      unit: 'rating 0–5',
      observationCount: histogramAvailable ? histogramTotal : 0,
      observationLabel: 'reviews in the daily window',
      exactPointCount: days.length,
      pointCount: dailyMeanPoints.length,
      maxVisualPoints,
      downsampled: visualDays.downsampled,
      points: dailyMeanPoints,
      table: dailyMeanTable,
      tableId: dailyMeanTable.id,
    },
  };

  const summary = {
    tick,
    windowMonths: windowMonthsRequested,
    maxMonths: KPI_PANEL_MAX_MONTH_WINDOW,
    monthsElapsed: rawMonths.length,
    daysElapsed: rawDays.length,
    currentMonth: currentMonth
      ? {
        periodId: currentMonth.periodId,
        label: currentMonth.label,
        state: currentMonth.state,
        partial: currentMonth.partial,
        partialNote: currentMonth.partialNote,
        revenueDisplay: currentMonth.display.revenue,
        revenueMinorUnits: currentMonth.revenueMinorUnits,
        meanRatingDisplay: currentMonth.display.meanRating,
        ratingState: currentMonth.ratingState,
        ratingReason: currentMonth.ratingReason,
        completeness: currentMonth.display.completeness,
      }
      : null,
    currentDay: currentDay
      ? {
        periodId: currentDay.periodId,
        label: currentDay.label,
        state: currentDay.state,
        revenueDisplay: currentDay.display.revenue,
        completedRidesDisplay: currentDay.display.completedRides,
        meanRatingDisplay: currentDay.display.meanRating,
        ratingState: currentDay.ratingState,
        ratingReason: currentDay.ratingReason,
      }
      : null,
    realizedRevenueState: currentMonth?.state ?? 'NO_DATA',
    realizedRevenueDisplay: currentMonth?.display.revenue ?? 'no data',
    projectionText: projection.note,
    histogram: {
      state: monthTotals.state ?? 'NO_DATA',
      ratingState: monthTotals.ratingState ?? 'NO_DATA',
      ratingUnavailableReason: monthTotals.ratingUnavailableReason ?? monthTotals.ratingReason ?? null,
      reviewCount: histogramAvailable ? histogramTotal : null,
      ratingSum: histogramAvailable ? monthTotals.ratingSum ?? null : null,
      meanRating: histogramAvailable ? monthTotals.meanRating ?? null : null,
      counts: histogramArray ? Object.freeze(histogramArray) : null,
    },
    monthTotals,
    dayTotals,
    cumulative: cloneFreeze(readModel.cumulative ?? null),
    projection,
    visualDownsampling: {
      maxVisualPoints,
      defaultVisualPoints: KPI_PANEL_DEFAULT_VISUAL_POINTS,
      hardMaxVisualPoints: KPI_PANEL_MAX_VISUAL_POINTS,
      downsampled: visualDays.downsampled,
      exactPointCount: days.length,
      visualPointCount: visualDays.points.length,
      exactDaysRetained: true,
    },
    historyScans: 0,
    ledgerScans: 0,
    reviewScans: 0,
    xpWrites: 0,
    sideEffects: cloneFreeze(readModel.sideEffects ?? {
      xpWrites: 0,
      profileWrites: 0,
      learningJobs: 0,
      demandWrites: 0,
      ratingToDemandFeedback: false,
    }),
  };

  return cloneFreeze({
    ok: true,
    version: KPI_PANEL_VERSION,
    kind: 'KPI_HISTORY_PROJECTION',
    tick,
    currency: typeof readModel.currency === 'string' ? readModel.currency : 'SDA',
    economyClockVersion: readModel.economyClockVersion ?? null,
    configId: readModel.configId ?? null,
    epochIndex: readModel.epochIndex ?? null,
    epochStartTick: readModel.epochStartTick ?? null,
    date: cloneFreeze(readModel.date ?? null),
    summary,
    months,
    days,
    visualDays: visualDays.points,
    charts,
    tables: {
      months: monthlyRevenueTable,
      days: dailyRidesTable,
      histogram: histogramTable,
      exactDays: exactDaysTable,
    },
    projection,
    currentMonth,
    currentDay,
    monthTotals,
    dayTotals,
    cumulative: cloneFreeze(readModel.cumulative ?? null),
    historyScans: 0,
    ledgerScans: 0,
    reviewScans: 0,
    xpWrites: 0,
    sideEffects: summary.sideEffects,
  });
}

export const projectKpiReadModel = buildKpiHistoryProjection;

/**
 * UI read service over the real KPI store read model. It calls only
 * `kpi.readModel`, keeps no history/ledger/store/clock of its own and records
 * structural zero history scans / XP writes.
 */
export function createKpiUiService(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createKpiUiService requires an options object');
  const { kpi } = options;
  if (!kpi || typeof kpi.readModel !== 'function') {
    throw new TypeError('createKpiUiService requires a KPI store with readModel()');
  }
  const getTick = typeof options.getTick === 'function' ? options.getTick : () => 0;
  const defaultMonths = normalizeMonthWindow(options.defaultMonths ?? KPI_PANEL_DEFAULT_MONTH_WINDOW);
  const defaultVisualPoints = normalizeVisualPoints(options.visualPoints ?? KPI_PANEL_DEFAULT_VISUAL_POINTS);
  const defaultDayWindow = Number.isSafeInteger(options.dayWindow) && options.dayWindow > 0
    ? Math.min(options.dayWindow, 512)
    : KPI_PANEL_DEFAULT_DAY_WINDOW;
  const counters = {
    reads: 0,
    errors: 0,
    lastFailure: null,
  };

  function read(readOptions = {}) {
    const opts = isPlainObject(readOptions) ? readOptions : {};
    const tick = validTick(opts.tick)
      ? opts.tick
      : (validTick(getTick()) ? getTick() : 0);
    const months = normalizeMonthWindow(opts.months ?? opts.windowMonths ?? defaultMonths);
    const visualPoints = normalizeVisualPoints(opts.visualPoints ?? opts.maxVisualPoints ?? defaultVisualPoints);
    const days = Number.isSafeInteger(opts.days) && opts.days > 0
      ? Math.min(opts.days, 512)
      : defaultDayWindow;
    counters.reads += 1;
    try {
      const readModel = kpi.readModel({ tick, months, days });
      return buildKpiHistoryProjection(readModel, {
        tick,
        windowMonths: months,
        maxVisualPoints: visualPoints,
      });
    } catch (error) {
      counters.errors += 1;
      const reason = typeof error?.reason === 'string' ? error.reason : null;
      const message = typeof error?.message === 'string' ? error.message : String(error);
      counters.lastFailure = { tick, reason, message };
      return cloneFreeze({
        ok: false,
        version: KPI_PANEL_VERSION,
        kind: 'KPI_HISTORY_PROJECTION',
        code: KPI_UI_CODES.READ_FAILED,
        reason,
        message,
        tick,
        historyScans: 0,
        xpWrites: 0,
      });
    }
  }

  function stats() {
    return cloneFreeze({
      version: KPI_PANEL_VERSION,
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
    version: KPI_PANEL_VERSION,
    read,
    stats,
    historyScans: 0,
    xpWrites: 0,
  });
}

/* -------------------------------------------------------------------------- */
/* Accessible dialog rendering                                                */
/* -------------------------------------------------------------------------- */

function createNode(doc, tag, options = {}) {
  const node = doc.createElement(tag);
  if (options.id) node.id = options.id;
  if (options.className) node.className = options.className;
  if (options.text !== undefined) node.textContent = String(options.text);
  if (options.attrs) {
    for (const [name, value] of Object.entries(options.attrs)) {
      if (value !== undefined && value !== null && value !== false) node.setAttribute(name, String(value));
    }
  }
  return node;
}

function percentWidth(value, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return 0;
  if (value <= 0) return 0;
  return Math.max(2, Math.min(100, Math.round((value / max) * 100)));
}

function renderChart(doc, chart, options = {}) {
  const figure = createNode(doc, 'figure', {
    id: `kpi-chart-${chart.id}`,
    className: 'kpi-chart',
    attrs: {
      'data-kpi-chart': chart.id,
      'data-period': chart.periodKind,
      'data-unit': chart.unit,
      'data-observation-count': chart.observationCount,
      'data-exact-points': chart.exactPointCount,
      'data-visual-points': chart.pointCount,
      'data-downsampled': chart.downsampled ? 'true' : 'false',
    },
  });
  const caption = createNode(doc, 'figcaption', {
    className: 'kpi-chart-caption',
    text: `${chart.title} — period: ${chart.period} · unit: ${chart.unit} · observations: ${chart.observationCount} (${chart.observationLabel})${chart.downsampled ? ` · visual downsampled to ${chart.maxVisualPoints} points (exact values in table)` : ''}`,
  });
  figure.appendChild(caption);

  const plot = createNode(doc, 'div', {
    className: 'kpi-chart-bars',
    attrs: {
      role: 'list',
      'aria-label': `${chart.title} chart`,
    },
  });
  const numericPoints = chart.points.filter((point) => typeof point.value === 'number' && Number.isFinite(point.value));
  const maxValue = chart.id === 'rating-histogram' || chart.id === 'average-rating' || chart.id === 'daily-mean'
    ? (chart.id === 'rating-histogram' ? Math.max(1, ...numericPoints.map((point) => point.value)) : 5)
    : Math.max(1, ...numericPoints.map((point) => point.value));
  for (const point of chart.points) {
    const row = createNode(doc, 'div', {
      className: `kpi-point${point.partial ? ' kpi-point-partial' : ''}${point.state === 'NO_DATA' ? ' kpi-point-nodata' : ''}`,
      attrs: {
        role: 'listitem',
        tabindex: '0',
        'data-kpi-point': point.id ?? point.rowKey ?? point.label,
        'data-value-state': point.valueState ?? point.state ?? '',
        'data-exact-points': point.exactPoints ?? 1,
        title: point.tooltip ?? '',
        'aria-label': point.tooltip ?? `${point.label}: ${point.display ?? point.value ?? 'no data'}`,
      },
    });
    row.appendChild(createNode(doc, 'span', { className: 'kpi-point-label', text: point.label }));
    const track = createNode(doc, 'span', {
      className: 'kpi-bar-track',
      attrs: { 'aria-hidden': 'true' },
    });
    const fill = createNode(doc, 'span', { className: 'kpi-bar-fill' });
    if (point.partial) fill.className = 'kpi-bar-fill kpi-bar-fill-partial';
    const width = typeof point.value === 'number' ? percentWidth(point.value, maxValue) : 0;
    fill.setAttribute('style', `width:${width}%`);
    track.appendChild(fill);
    row.appendChild(track);
    row.appendChild(createNode(doc, 'span', {
      className: 'kpi-point-value',
      text: point.display ?? (point.value === null || point.value === undefined ? 'no data' : String(point.value)),
    }));
    if (point.partial && point.note) {
      row.appendChild(createNode(doc, 'span', { className: 'kpi-point-note', text: point.note }));
    }
    if (point.ratingState && point.ratingState !== 'AVAILABLE') {
      row.appendChild(createNode(doc, 'span', {
        className: 'kpi-point-state',
        text: point.ratingReason ? `${point.ratingState} [${point.ratingReason}]` : point.ratingState,
      }));
    }
    plot.appendChild(row);
  }
  if (options.projectionPoint) {
    const point = options.projectionPoint;
    const row = createNode(doc, 'div', {
      className: 'kpi-point kpi-projection-point',
      attrs: {
        role: 'listitem',
        tabindex: '0',
        'data-kpi-projection': 'true',
        'data-value-state': 'AVAILABLE',
        'data-separate': 'true',
        'data-replaces-realized-revenue': 'false',
        title: point.tooltip,
        'aria-label': point.tooltip,
      },
    });
    row.appendChild(createNode(doc, 'span', { className: 'kpi-point-label', text: point.label }));
    const track = createNode(doc, 'span', { className: 'kpi-bar-track', attrs: { 'aria-hidden': 'true' } });
    const fill = createNode(doc, 'span', { className: 'kpi-bar-fill kpi-bar-fill-projection' });
    fill.setAttribute('style', `width:${percentWidth(point.value, maxValue)}%`);
    track.appendChild(fill);
    row.appendChild(track);
    row.appendChild(createNode(doc, 'span', { className: 'kpi-point-value', text: point.display }));
    row.appendChild(createNode(doc, 'span', { className: 'kpi-point-note', text: 'separate projected bar — realized revenue unchanged' }));
    plot.appendChild(row);
  }
  figure.appendChild(plot);

  if (options.projectionStatus) {
    figure.appendChild(createNode(doc, 'p', {
      className: 'kpi-projection-status',
      attrs: {
        'data-kpi-projection-status': options.projectionStatus.state,
        'data-kpi-projection-reasons': options.projectionStatus.reasons.join(','),
      },
      text: options.projectionStatus.note,
    }));
  }

  const tableSpec = chart.table;
  if (tableSpec) {
    const scroll = createNode(doc, 'div', {
      className: 'kpi-table-scroll',
      attrs: {
        tabindex: '0',
        role: 'region',
        'aria-label': `${chart.title} exact values table`,
      },
    });
    const table = createNode(doc, 'table', {
      id: tableSpec.id,
      className: 'kpi-table',
      attrs: {
        tabindex: '0',
        'data-kpi-table': tableSpec.kind,
        'data-chart-id': chart.id,
      },
    });
    const tableCaption = createNode(doc, 'caption', { text: tableSpec.caption });
    table.appendChild(tableCaption);
    const thead = createNode(doc, 'thead');
    const headerRow = createNode(doc, 'tr');
    for (const column of tableSpec.columns) {
      headerRow.appendChild(createNode(doc, 'th', {
        text: column.label,
        attrs: { scope: 'col' },
      }));
    }
    thead.appendChild(headerRow);
    table.appendChild(thead);
    const tbody = createNode(doc, 'tbody');
    for (const row of tableSpec.rows) {
      const tr = createNode(doc, 'tr', {
        attrs: {
          'data-row-key': row.rowKey ?? '',
          ...(row.state ? { 'data-state': row.state } : {}),
          ...(row.partial ? { 'data-partial': 'true' } : {}),
        },
      });
      const firstValue = row[tableSpec.columns[0].key];
      tr.appendChild(createNode(doc, 'th', {
        text: firstValue === undefined || firstValue === null ? 'no data' : firstValue,
        attrs: { scope: 'row' },
      }));
      for (let index = 1; index < tableSpec.columns.length; index += 1) {
        const column = tableSpec.columns[index];
        const value = row[column.key];
        tr.appendChild(createNode(doc, 'td', {
          text: value === undefined || value === null ? 'no data' : String(value),
        }));
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    scroll.appendChild(table);
    figure.appendChild(scroll);
  }
  return figure;
}

function renderExactDaysTable(doc, tableSpec) {
  const section = createNode(doc, 'section', {
    id: 'kpi-section-exact-days',
    className: 'kpi-section',
    attrs: { 'data-kpi-section': 'exact-days' },
  });
  section.appendChild(createNode(doc, 'h3', { className: 'kpi-section-title', text: 'Exact simulated days' }));
  const scroll = createNode(doc, 'div', {
    className: 'kpi-table-scroll',
    attrs: { tabindex: '0', role: 'region', 'aria-label': 'Exact simulated days table' },
  });
  const table = createNode(doc, 'table', {
    id: tableSpec.id,
    className: 'kpi-table',
    attrs: { tabindex: '0', 'data-kpi-table': tableSpec.kind },
  });
  table.appendChild(createNode(doc, 'caption', { text: tableSpec.caption }));
  const thead = createNode(doc, 'thead');
  const headerRow = createNode(doc, 'tr');
  for (const column of tableSpec.columns) {
    headerRow.appendChild(createNode(doc, 'th', { text: column.label, attrs: { scope: 'col' } }));
  }
  thead.appendChild(headerRow);
  table.appendChild(thead);
  const tbody = createNode(doc, 'tbody');
  for (const row of tableSpec.rows) {
    const tr = createNode(doc, 'tr', {
      attrs: { 'data-row-key': row.rowKey ?? '', 'data-state': row.state ?? '' },
    });
    tr.appendChild(createNode(doc, 'th', { text: row.label, attrs: { scope: 'row' } }));
    for (let index = 1; index < tableSpec.columns.length; index += 1) {
      const value = row[tableSpec.columns[index].key];
      tr.appendChild(createNode(doc, 'td', {
        text: value === undefined || value === null ? 'no data' : String(value),
      }));
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  scroll.appendChild(table);
  section.appendChild(scroll);
  return section;
}

function renderKpiProjection(projection, ui, state) {
  const doc = ui.doc;
  ui.clear();
  if (!projection || projection.ok !== true) {
    const reason = projection?.reason ?? projection?.code ?? 'READ_FAILED';
    ui.setStatus(`${KPI_UI_CODES.READ_FAILED} — ${reason}${projection?.message ? `: ${projection.message}` : ''}`);
    const empty = createNode(doc, 'p', {
      id: 'kpi-unavailable',
      className: 'kpi-empty',
      text: `KPI history unavailable (${reason}). No history is scanned and no values are invented.`,
    });
    ui.add(empty);
    return;
  }
  const summary = projection.summary;
  const section = createNode(doc, 'section', {
    id: 'kpi-section-summary',
    className: 'kpi-section',
    attrs: { 'data-kpi-section': 'summary' },
  });
  section.appendChild(createNode(doc, 'h3', { className: 'kpi-section-title', text: 'Simulated KPI summary' }));

  const selectorRow = createNode(doc, 'div', { className: 'kpi-selector-row' });
  const selectorLabel = createNode(doc, 'label', {
    text: 'Simulated month window',
    attrs: { for: 'kpi-window-select' },
  });
  const select = createNode(doc, 'select', {
    id: 'kpi-window-select',
    className: 'kpi-select',
    attrs: {
      'aria-label': 'Simulated month window (default 12, maximum 24)',
      'data-kpi-window': String(state.windowMonths),
    },
  });
  for (const months of [12, 24]) {
    const option = createNode(doc, 'option', {
      text: `${months} simulated months`,
      attrs: { value: String(months) },
    });
    if (months === state.windowMonths) option.setAttribute('selected', 'selected');
    select.appendChild(option);
  }
  select.value = String(state.windowMonths);
  select.addEventListener('change', () => {
    const next = normalizeMonthWindow(Number(select.value), state.windowMonths);
    if (next === state.windowMonths) return;
    state.windowMonths = next;
    if (state.panel && state.panel.isOpen) {
      const lastTick = state.panel.stats().lastOutcome && Number.isInteger(state.panel.stats().lastOutcome.tick)
        ? state.panel.stats().lastOutcome.tick
        : 0;
      state.panel.refresh(lastTick + KPI_UI_REFRESH_TICKS);
    }
  });
  selectorRow.appendChild(selectorLabel);
  selectorRow.appendChild(select);
  section.appendChild(selectorRow);

  const summaryBox = createNode(doc, 'div', {
    id: 'kpi-summary',
    className: 'kpi-summary',
    attrs: {
      'data-window-months': String(summary.windowMonths),
      'data-max-months': String(summary.maxMonths),
      'data-months-elapsed': String(summary.monthsElapsed),
      'data-days-elapsed': String(summary.daysElapsed),
      'data-realized-revenue-state': summary.realizedRevenueState,
      'data-projection-state': summary.projection.state,
      'data-history-scans': String(projection.historyScans),
      'data-xp-writes': String(projection.xpWrites),
      'data-tick': String(summary.tick),
    },
  });
  const list = [
    `Simulated KPI history · tick ${summary.tick} · window ${summary.windowMonths} simulated months (maximum ${summary.maxMonths}) · elapsed ${summary.monthsElapsed} simulated months / ${summary.daysElapsed} simulated days (only elapsed/retained slots are shown)`,
    `Current simulated month: ${summary.currentMonth ? `${summary.currentMonth.label} · state ${summary.currentMonth.state} · realized revenue ${summary.currentMonth.revenueDisplay} · mean rating ${summary.currentMonth.meanRatingDisplay} · completeness ${summary.currentMonth.completeness}` : 'no data'}${summary.currentMonth?.partialNote ? ` · ${summary.currentMonth.partialNote}` : ''}`,
    `Current simulated day: ${summary.currentDay ? `${summary.currentDay.label} · state ${summary.currentDay.state} · revenue ${summary.currentDay.revenueDisplay} · completed rides ${summary.currentDay.completedRidesDisplay} · mean rating ${summary.currentDay.meanRatingDisplay}` : 'no data'}`,
    `Realized revenue (current simulated month): ${summary.realizedRevenueDisplay} · NEVER replaced by projection`,
    `Projection: ${summary.projection.state}${summary.projection.reasons.length ? ` [${summary.projection.reasons.join(', ')}]` : ''} · thresholds ${summary.projection.thresholds.minTerminalRides} terminal rides / ${summary.projection.thresholds.minExposureSeconds} s exposure · ${summary.projection.note}`,
    `Selected-period totals: revenue ${summary.monthTotals.state === 'AVAILABLE' ? formatMinorUnitsSda(summary.monthTotals.revenueMinorUnits) : 'no data'} · terminal rides ${summary.monthTotals.state === 'AVAILABLE' ? summary.monthTotals.terminalRides : 'no data'} · reviews ${summary.monthTotals.state === 'AVAILABLE' ? summary.monthTotals.reviewCount : 'no data'} · mean rating ${formatMeanRating(summary.monthTotals.ratingSum, summary.monthTotals.reviewCount, { state: summary.monthTotals.ratingState, reason: summary.monthTotals.ratingUnavailableReason ?? summary.monthTotals.ratingReason })}`,
    `Visual downsampling: default ${summary.visualDownsampling.defaultVisualPoints} points · max ${summary.visualDownsampling.hardMaxVisualPoints} · used ${summary.visualDownsampling.maxVisualPoints} · exact days retained ${summary.visualDownsampling.exactDaysRetained} (${summary.visualDownsampling.exactPointCount} exact → ${summary.visualDownsampling.visualPointCount} visual) · historyScans ${projection.historyScans} · xpWrites ${projection.xpWrites}`,
  ];
  for (const line of list) {
    summaryBox.appendChild(createNode(doc, 'p', { className: 'kpi-line', text: line }));
  }
  section.appendChild(summaryBox);
  ui.add(section);

  const chartsSection = createNode(doc, 'section', {
    id: 'kpi-section-charts',
    className: 'kpi-section',
    attrs: { 'data-kpi-section': 'charts' },
  });
  chartsSection.appendChild(createNode(doc, 'h3', { className: 'kpi-section-title', text: 'Charts, exact tables and tooltips' }));
  chartsSection.appendChild(renderChart(doc, projection.charts.monthlyRevenue, {
    projectionPoint: projection.charts.monthlyRevenue.projectionPoint,
    projectionStatus: projection.projection,
  }));
  chartsSection.appendChild(renderChart(doc, projection.charts.averageRating));
  chartsSection.appendChild(renderChart(doc, projection.charts.completedRidesPerDay));
  chartsSection.appendChild(renderChart(doc, projection.charts.reviewsPerDay));
  chartsSection.appendChild(renderChart(doc, projection.charts.ratingHistogram));
  chartsSection.appendChild(renderChart(doc, projection.charts.dailyMean));
  ui.add(chartsSection);
  ui.add(renderExactDaysTable(doc, projection.tables.exactDays));
}

/**
 * Mount the single accessible KPI history dialog on the shared PBI 336 panel
 * host. The host owns focus/Escape/pause policy; this wrapper owns only the
 * chosen window state and forwards service reads.
 */
export function createKpiPanel(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createKpiPanel requires { host, service }');
  const { host, service } = options;
  if (!host || typeof host.createPanel !== 'function') {
    throw new TypeError('createKpiPanel requires a panel host (createPanel)');
  }
  if (!service || typeof service.read !== 'function' || typeof service.stats !== 'function') {
    throw new TypeError('createKpiPanel requires the KPI UI service');
  }
  const state = {
    windowMonths: normalizeMonthWindow(options.windowMonths ?? KPI_PANEL_DEFAULT_MONTH_WINDOW),
    panel: null,
    reads: 0,
    renders: 0,
  };

  state.panel = host.createPanel({
    id: typeof options.id === 'string' && options.id ? options.id : KPI_PANEL_ID,
    title: KPI_PANEL_LABELS.TITLE,
    description: KPI_PANEL_LABELS.DESCRIPTION,
    trigger: {
      label: KPI_PANEL_LABELS.TRIGGER,
      id: 'kpi-trigger',
      className: 'panel-trigger kpi-trigger',
      ...(options.triggerParent ? { parent: options.triggerParent } : {}),
    },
    read: (args) => {
      state.reads += 1;
      return service.read({
        tick: args && args.tick !== undefined && args.tick !== null ? args.tick : undefined,
        months: state.windowMonths,
      });
    },
    render: (projection, ui) => {
      state.renders += 1;
      renderKpiProjection(projection, ui, state);
    },
  });

  const panel = state.panel;
  return Object.freeze({
    version: KPI_PANEL_VERSION,
    id: panel.id,
    panel,
    service,
    get windowMonths() {
      return state.windowMonths;
    },
    setWindowMonths(months) {
      if (!panel.isOpen) return SKIPPED_CLOSED_OUTCOME();
      const next = normalizeMonthWindow(months, state.windowMonths);
      if (next === state.windowMonths) return panel.stats().lastOutcome ?? null;
      state.windowMonths = next;
      const lastTick = panel.stats().lastOutcome && Number.isInteger(panel.stats().lastOutcome.tick)
        ? panel.stats().lastOutcome.tick
        : 0;
      return panel.refresh(lastTick + KPI_UI_REFRESH_TICKS);
    },
    refresh(tick) {
      return panel.refresh(tick);
    },
    update(tick) {
      return panel.update(tick);
    },
    stats() {
      return cloneFreeze({
        ...panel.stats(),
        service: service.stats(),
        windowMonths: state.windowMonths,
        historyScans: 0,
        xpWrites: 0,
        globalListeners: 0,
      });
    },
    dispose() {
      return panel.dispose();
    },
  });
}

function SKIPPED_CLOSED_OUTCOME() {
  return cloneFreeze({
    code: KPI_UI_CODES.SKIPPED_CLOSED,
    reads: 0,
    renders: 0,
    changed: false,
    tick: null,
  });
}
