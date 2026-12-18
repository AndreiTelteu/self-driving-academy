/**
 * City dashboard, consequence feedback read model and consequence HUD
 * (PBI 348). Projects existing ride, health, incident, exposure and ETA read
 * models into an accessible read-only `City` dialog and a single changed-plan
 * `role="status"` consequence strip without adding a ledger or store.
 *
 * Responsibility: pure projection helpers over real owner read models; a UI
 * read service; an accessible panel on the shared PBI 336 host; a consequence
 * feedback comparison of the current simulated day against the immediately
 * previous simulated day from the same KPI snapshot using exact copied buckets
 * (revenue, completed/failed/cancelled rides, reviewCount, ratingSum,
 * histogram 0-5, mean = ratingSum / reviewCount); and a consequence HUD that
 * stays hidden before the first commercial event and updates only when the
 * projected plan text changes.
 * Invariants: missing owners stay UNAVAILABLE with closed reasons (never zero),
 * blocked counts are zero only with a real health/fact owner, total distance
 * sums real planned route lengths, exposure is CERTIFIED or NOT_CERTIFIED when
 * truncated, no XP ledger verifies structural xp { debits: 0, credits: 0,
 * negativeCredits: false }, mission plan is NONE with xpGranted 0, forbidden
 * consequence copy (-XP / loss / penalty / negative XP) is never emitted, zero
 * window/document listeners, closed panel update/refresh returns
 * SKIPPED_CLOSED with zero reads/renders, open refresh <= 10 Hz (12 ticks),
 * structural historyScans: 0 and historyRebuilds: 0.
 * Contract: constants/codes, `projectCityConsequenceFeedback(kpiReadModel,
 * options)`, `buildCityConsequenceHudPlan(consequence)`,
 * `projectCityDashboard(input)`, `createCityUiService(options)`,
 * `createCityPanel({ host, service, triggerParent? })`,
 * `createConsequenceHud({ document?, parent?, service?, read?, isActive?,
 * active?, id? })`.
 */

export const CITY_PANEL_VERSION = '348-city-panel-v1';
export const CITY_PANEL_ID = 'city';
export const CITY_CONSEQUENCE_HUD_ID = 'city-consequence-hud';
export const CITY_UI_TICK_HZ = 120;
export const CITY_UI_REFRESH_HZ = 10;
export const CITY_UI_REFRESH_TICKS = 12;
export const CITY_PANEL_DEFAULT_MONTH_WINDOW = 2;
export const CITY_PANEL_DEFAULT_DAY_WINDOW = 14;
export const CITY_PANEL_MAX_CONSEQUENCE_DAYS = 14;

export const CITY_OWNER_STATES = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  UNAVAILABLE: 'UNAVAILABLE',
});

export const CITY_UNAVAILABLE_REASONS = Object.freeze({
  NO_KPI_OWNER: 'NO_KPI_OWNER',
  NO_RIDE_LIFECYCLE_OWNER: 'NO_RIDE_LIFECYCLE_OWNER',
  NO_FLEET_HEALTH_OWNER: 'NO_FLEET_HEALTH_OWNER',
  NO_BLOCK_FACTS_OWNER: 'NO_BLOCK_FACTS_OWNER',
  NO_INCIDENT_OWNER: 'NO_INCIDENT_OWNER',
  NO_INCIDENT_EVIDENCE: 'NO_INCIDENT_EVIDENCE',
  NO_ETA_OWNER: 'NO_ETA_OWNER',
  NO_PASSENGER_OWNER: 'NO_PASSENGER_OWNER',
  NO_DISTANCE_OWNER: 'NO_DISTANCE_OWNER',
  NO_DATA: 'NO_DATA',
  NO_EXPOSURE: 'NO_EXPOSURE',
  NO_ETA_ESTIMATES: 'NO_ETA_ESTIMATES',
  NO_COMMERCIAL_EVENT: 'NO_COMMERCIAL_EVENT',
  ROUTE_DISTANCE_MISSING: 'ROUTE_DISTANCE_MISSING',
  NOT_CERTIFIED: 'NOT_CERTIFIED',
  INVALID_READ_MODEL: 'INVALID_READ_MODEL',
  READ_FAILED: 'READ_FAILED',
});

export const CITY_CONSEQUENCE_STATES = Object.freeze({
  COMPARABLE: 'COMPARABLE',
  NO_BASELINE: 'NO_BASELINE',
  NO_EVENT: 'NO_EVENT',
});

export const CITY_DIRECTIONS = Object.freeze({
  UP: 'UP',
  DOWN: 'DOWN',
  FLAT: 'FLAT',
  UNKNOWN: 'UNKNOWN',
});

export const CITY_RATING_AVAILABILITY = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  CURRENT_EMPTY: 'CURRENT_EMPTY',
  BASELINE_EMPTY: 'BASELINE_EMPTY',
  NO_BASELINE: 'NO_BASELINE',
});

export const CITY_MISSION_PLAN_STATES = Object.freeze({
  NONE: 'NONE',
});

export const CITY_CONSEQUENCE_HUD_CODES = Object.freeze({
  UPDATED: 'UPDATED',
  SKIPPED_UNCHANGED: 'SKIPPED_UNCHANGED',
  SKIPPED_THROTTLED: 'SKIPPED_THROTTLED',
  SKIPPED_CLOSED: 'SKIPPED_CLOSED',
  INVALID_TICK: 'INVALID_TICK',
  READ_FAILED: 'READ_FAILED',
});

export const CITY_UI_CODES = Object.freeze({
  REFRESHED: 'REFRESHED',
  SKIPPED_UNCHANGED: 'SKIPPED_UNCHANGED',
  SKIPPED_THROTTLED: 'SKIPPED_THROTTLED',
  SKIPPED_CLOSED: 'SKIPPED_CLOSED',
  READ_FAILED: 'READ_FAILED',
  INVALID_TICK: 'INVALID_TICK',
});

export const CITY_CONSEQUENCE_FORBIDDEN_COPY = Object.freeze([
  '-XP',
  'loss',
  'penalty',
  'negative XP',
]);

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

export function formatDistanceM(distanceM) {
  if (distanceM === null || distanceM === undefined) return 'no data';
  if (typeof distanceM !== 'number' || !Number.isFinite(distanceM)) return 'n/a';
  return `${Number(distanceM.toFixed(3))} m`;
}

export function formatExposureSeconds(seconds) {
  if (seconds === null || seconds === undefined) return 'no data';
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return 'n/a';
  return `${Number(seconds.toFixed(3))} s`;
}

function exactRatingText(ratingSum, reviewCount, ratingState, ratingReason) {
  if (ratingState !== 'AVAILABLE') {
    if (ratingReason === 'NO_DATA' || ratingReason === 'NO_REVIEWS') return ratingReason;
    return 'NO_REVIEWS';
  }
  if (reviewCount > 0) {
    const mean = ratingSum / reviewCount;
    return `${Number(mean.toFixed(4))} (ratingSum ${ratingSum} / reviewCount ${reviewCount})`;
  }
  return 'NO_REVIEWS';
}

function unavailable(reason, extra = {}) {
  return cloneFreeze({
    state: CITY_OWNER_STATES.UNAVAILABLE,
    reason,
    ...extra,
  });
}

function copyKpiBucket(bucket, kind) {
  if (!isPlainObject(bucket) || bucket.state === 'NO_DATA' || bucket.state === undefined) {
    const meta = isPlainObject(bucket) ? bucket : {};
    return cloneFreeze({
      kind,
      state: 'NO_DATA',
      hasData: false,
      periodId: typeof meta.periodId === 'string' ? meta.periodId : null,
      dayNumber: intOrNull(meta.dayNumber),
      dayOfMonth: intOrNull(meta.dayOfMonth),
      monthNumber: intOrNull(meta.monthNumber),
      day: intOrNull(meta.day),
      month: intOrNull(meta.month),
      completeness: typeof meta.completeness === 'string' ? meta.completeness : null,
      partial: meta.completeness === 'PARTIAL' || meta.partial === true,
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
      service: null,
      eventCount: 0,
    });
  }
  const reviewCount = intOrNull(bucket.reviewCount) ?? 0;
  const ratingSum = intOrNull(bucket.ratingSum) ?? 0;
  const hasReviews = reviewCount > 0;
  return cloneFreeze({
    kind,
    state: 'AVAILABLE',
    hasData: true,
    periodId: typeof bucket.periodId === 'string' ? bucket.periodId : null,
    dayNumber: intOrNull(bucket.dayNumber),
    dayOfMonth: intOrNull(bucket.dayOfMonth),
    monthNumber: intOrNull(bucket.monthNumber),
    day: intOrNull(bucket.day),
    month: intOrNull(bucket.month),
    startTick: intOrNull(bucket.startTick),
    endTick: intOrNull(bucket.endTick),
    completeness: typeof bucket.completeness === 'string' ? bucket.completeness : null,
    partial: bucket.completeness === 'PARTIAL' || bucket.partial === true,
    observedTicks: intOrNull(bucket.observedTicks),
    observedSeconds: finiteOrNull(bucket.observedSeconds),
    revenueMinorUnits: intOrNull(bucket.revenueMinorUnits),
    completedRides: intOrNull(bucket.completedRides),
    failedRides: intOrNull(bucket.failedRides),
    cancelledRides: intOrNull(bucket.cancelledRides),
    terminalRides: intOrNull(bucket.terminalRides),
    reviewCount,
    ratingSum,
    ratingHistogram: Array.isArray(bucket.ratingHistogram)
      ? Object.freeze(bucket.ratingHistogram.slice(0, 6))
      : null,
    meanRating: hasReviews ? ratingSum / reviewCount : null,
    ratingState: hasReviews ? 'AVAILABLE' : 'UNAVAILABLE',
    ratingReason: hasReviews ? null : 'NO_REVIEWS',
    exposureTicks: intOrNull(bucket.exposureTicks),
    exposureSeconds: finiteOrNull(bucket.exposureSeconds),
    exposureState: typeof bucket.exposureState === 'string' ? bucket.exposureState : null,
    exposureReason: typeof bucket.exposureReason === 'string' ? bucket.exposureReason : null,
    exposureUncertifiedTicks: intOrNull(bucket.exposureUncertifiedTicks),
    exposureUncertifiedSeconds: finiteOrNull(bucket.exposureUncertifiedSeconds),
    exposureUncertifiedCount: intOrNull(bucket.exposureUncertifiedCount),
    service: isPlainObject(bucket.service) ? cloneFreeze(bucket.service) : null,
    eventCount: intOrNull(bucket.eventCount) ?? 0,
  });
}

function exactDayCopy(day) {
  const bucket = copyKpiBucket(day, 'DAY');
  if (!bucket.hasData) {
    return cloneFreeze({
      ...bucket,
      serviceIncidents: null,
      lowReviews: null,
    });
  }
  const histogram = bucket.ratingHistogram;
  const serviceIncidents = (bucket.failedRides ?? 0) + (bucket.cancelledRides ?? 0);
  const lowReviews = Array.isArray(histogram)
    ? (histogram[0] ?? 0) + (histogram[1] ?? 0) + (histogram[2] ?? 0)
    : null;
  return cloneFreeze({
    ...bucket,
    serviceIncidents,
    lowReviews,
  });
}

function compareDirection(current, baseline) {
  if (typeof current !== 'number' || !Number.isFinite(current)) return CITY_DIRECTIONS.UNKNOWN;
  if (typeof baseline !== 'number' || !Number.isFinite(baseline)) return CITY_DIRECTIONS.UNKNOWN;
  if (current > baseline) return CITY_DIRECTIONS.UP;
  if (current < baseline) return CITY_DIRECTIONS.DOWN;
  return CITY_DIRECTIONS.FLAT;
}

function hasAnyCommercialEvent(readModel) {
  if (!isPlainObject(readModel)) return false;
  const cumulative = readModel.cumulative;
  if (isPlainObject(cumulative) && cumulative.state === 'AVAILABLE'
    && (cumulative.eventCount === undefined || (cumulative.eventCount ?? 0) > 0)) return true;
  for (const list of [readModel.days, readModel.months]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (isPlainObject(entry) && entry.state === 'AVAILABLE'
        && (entry.eventCount === undefined || (entry.eventCount ?? 0) > 0)) return true;
    }
  }
  for (const entry of [readModel.currentDay, readModel.currentMonth]) {
    if (isPlainObject(entry) && entry.state === 'AVAILABLE'
      && (entry.eventCount === undefined || (entry.eventCount ?? 0) > 0)) return true;
  }
  return false;
}

function findTickDay(readModel, tick) {
  if (isPlainObject(readModel.currentDay)) {
    const current = readModel.currentDay;
    if (validTick(current.startTick) && validTick(current.endTick)) {
      if (tick >= current.startTick && tick < current.endTick) return current;
    } else {
      return current;
    }
  }
  if (!Array.isArray(readModel.days)) return null;
  for (const entry of readModel.days) {
    if (!isPlainObject(entry)) continue;
    if (validTick(entry.startTick) && validTick(entry.endTick)
      && tick >= entry.startTick && tick < entry.endTick) return entry;
  }
  return readModel.days.length > 0 ? readModel.days[readModel.days.length - 1] : null;
}

function previousDayEntry(readModel, tickDay) {
  const days = Array.isArray(readModel.days) ? readModel.days : [];
  if (!isPlainObject(tickDay)) return null;
  const tickDayIndex = intOrNull(tickDay.periodIndex);
  const tickDayStart = intOrNull(tickDay.startTick);
  const tickDayEnd = intOrNull(tickDay.endTick);
  const duration = validTick(tickDayStart) && validTick(tickDayEnd) ? tickDayEnd - tickDayStart : null;
  for (const entry of days) {
    if (!isPlainObject(entry) || entry.state !== 'AVAILABLE') continue;
    if (entry.periodId && tickDay.periodId && entry.periodId === tickDay.periodId) continue;
    const entryIndex = intOrNull(entry.periodIndex);
    if (tickDayIndex !== null && entryIndex !== null && entryIndex === tickDayIndex - 1) return entry;
    if (duration !== null && validTick(tickDayStart) && intOrNull(entry.startTick) === tickDayStart - duration) {
      return entry;
    }
  }
  return null;
}

function lastRetainedAvailableDay(readModel, tickDay) {
  const days = Array.isArray(readModel.days) ? readModel.days : [];
  const tickStart = intOrNull(tickDay?.startTick);
  let best = null;
  for (const entry of days) {
    if (!isPlainObject(entry) || entry.state !== 'AVAILABLE') continue;
    const start = intOrNull(entry.startTick);
    if (tickStart !== null && start !== null && start >= tickStart) continue;
    if (best === null) {
      best = entry;
      continue;
    }
    const bestStart = intOrNull(best.startTick);
    if (start !== null && (bestStart === null || start > bestStart)) best = entry;
  }
  return best;
}

function styleFidelityFrom(options) {
  const lastReview = isPlainObject(options.lastReview) ? options.lastReview : null;
  let comfortTerm = null;
  if (lastReview) {
    if (Number.isFinite(lastReview.comfortPenalty)) comfortTerm = lastReview.comfortPenalty;
    else if (Number.isFinite(lastReview.comfortTerm)) comfortTerm = lastReview.comfortTerm;
    else if (Number.isFinite(lastReview.comfort?.appliedPenalty)) comfortTerm = lastReview.comfort.appliedPenalty;
    else if (Number.isFinite(lastReview.evidence?.comfort?.appliedPenalty)) {
      comfortTerm = lastReview.evidence.comfort.appliedPenalty;
    }
  }
  const rawMode = options.controlMode;
  const controlMode = typeof rawMode === 'string' && rawMode.length > 0 ? rawMode : null;
  return cloneFreeze({
    controlMode,
    controlModeState: controlMode === null ? CITY_OWNER_STATES.UNAVAILABLE : CITY_OWNER_STATES.AVAILABLE,
    controlModeReason: controlMode === null ? 'NO_CONTROL_MODE_OWNER' : null,
    comfortTerm,
    comfortTermState: comfortTerm === null ? CITY_OWNER_STATES.UNAVAILABLE : CITY_OWNER_STATES.AVAILABLE,
    comfortTermSource: lastReview ? 'LAST_REVIEW' : 'NO_REVIEW_RECORD',
    lastReviewRideId: lastReview && typeof lastReview.rideId === 'string' ? lastReview.rideId : null,
  });
}

/**
 * Pure day-over-day consequence feedback projection. Returns null before the
 * first commercial event; otherwise compares the current simulated day with
 * the immediately previous simulated day retained in the same snapshot using
 * exact copied buckets. First day with data is NO_BASELINE, never a decline;
 * a tick day without events is NO_EVENT with no invented comparison.
 */
export function projectCityConsequenceFeedback(kpiReadModel, options = {}) {
  if (!isPlainObject(kpiReadModel)) return null;
  if (!hasAnyCommercialEvent(kpiReadModel)) return null;
  const opts = isPlainObject(options) ? options : {};
  const tick = validTick(opts.tick) ? opts.tick : (validTick(kpiReadModel.tick) ? kpiReadModel.tick : 0);
  const tickDayRaw = findTickDay(kpiReadModel, tick);
  const tickDayAvailable = isPlainObject(tickDayRaw) && tickDayRaw.state === 'AVAILABLE';
  let current = null;
  let baseline = null;
  let currentDayMatchesTick = false;
  let reportedDaySource = 'NONE';
  let state;

  if (tickDayAvailable) {
    current = exactDayCopy(tickDayRaw);
    currentDayMatchesTick = true;
    reportedDaySource = 'TICK_DAY';
    const previousRaw = previousDayEntry(kpiReadModel, tickDayRaw);
    if (previousRaw) {
      baseline = exactDayCopy(previousRaw);
      state = CITY_CONSEQUENCE_STATES.COMPARABLE;
    } else {
      state = CITY_CONSEQUENCE_STATES.NO_BASELINE;
    }
  } else {
    const lastRetained = lastRetainedAvailableDay(kpiReadModel, tickDayRaw);
    if (lastRetained) {
      current = exactDayCopy(lastRetained);
      reportedDaySource = 'LAST_RETAINED_DAY';
    }
    currentDayMatchesTick = false;
    state = CITY_CONSEQUENCE_STATES.NO_EVENT;
  }

  let ratingAvailability;
  if (state === CITY_CONSEQUENCE_STATES.COMPARABLE) {
    if ((current.reviewCount ?? 0) === 0) ratingAvailability = CITY_RATING_AVAILABILITY.CURRENT_EMPTY;
    else if ((baseline.reviewCount ?? 0) === 0) ratingAvailability = CITY_RATING_AVAILABILITY.BASELINE_EMPTY;
    else ratingAvailability = CITY_RATING_AVAILABILITY.AVAILABLE;
  } else if (state === CITY_CONSEQUENCE_STATES.NO_BASELINE) {
    ratingAvailability = CITY_RATING_AVAILABILITY.NO_BASELINE;
  } else {
    ratingAvailability = current && (current.reviewCount ?? 0) === 0
      ? CITY_RATING_AVAILABILITY.CURRENT_EMPTY
      : CITY_RATING_AVAILABILITY.NO_BASELINE;
  }

  const comparable = state === CITY_CONSEQUENCE_STATES.COMPARABLE;
  const metric = (currentValue, baselineValue) => ({
    current: currentValue,
    baseline: baselineValue,
    direction: comparable ? compareDirection(currentValue, baselineValue) : CITY_DIRECTIONS.UNKNOWN,
  });
  const ratingDirection = ratingAvailability === CITY_RATING_AVAILABILITY.AVAILABLE && comparable
    ? compareDirection(current.meanRating, baseline.meanRating)
    : CITY_DIRECTIONS.UNKNOWN;
  const metrics = cloneFreeze({
    revenue: metric(
      current ? current.revenueMinorUnits : null,
      baseline ? baseline.revenueMinorUnits : null,
    ),
    completedRides: metric(
      current ? current.completedRides : null,
      baseline ? baseline.completedRides : null,
    ),
    failedRides: metric(
      current ? current.failedRides : null,
      baseline ? baseline.failedRides : null,
    ),
    cancelledRides: metric(
      current ? current.cancelledRides : null,
      baseline ? baseline.cancelledRides : null,
    ),
    serviceIncidents: metric(
      current ? current.serviceIncidents : null,
      baseline ? baseline.serviceIncidents : null,
    ),
    reviews: metric(
      current ? current.reviewCount : null,
      baseline ? baseline.reviewCount : null,
    ),
    rating: {
      currentMean: current ? current.meanRating : null,
      baselineMean: baseline ? baseline.meanRating : null,
      currentRatingSum: current ? current.ratingSum : null,
      baselineRatingSum: baseline ? baseline.ratingSum : null,
      currentReviewCount: current ? current.reviewCount : null,
      baselineReviewCount: baseline ? baseline.reviewCount : null,
      availability: ratingAvailability,
      direction: ratingDirection,
    },
    lowReviews: metric(
      current ? current.lowReviews : null,
      baseline ? baseline.lowReviews : null,
    ),
  });

  const directions = cloneFreeze({
    revenue: metrics.revenue.direction,
    completedRides: metrics.completedRides.direction,
    failedRides: metrics.failedRides.direction,
    cancelledRides: metrics.cancelledRides.direction,
    serviceIncidents: metrics.serviceIncidents.direction,
    reviews: metrics.reviews.direction,
    rating: ratingDirection,
    lowReviews: metrics.lowReviews.direction,
  });

  return cloneFreeze({
    version: CITY_PANEL_VERSION,
    kind: 'CITY_CONSEQUENCE_FEEDBACK',
    tick,
    state,
    reason: state === CITY_CONSEQUENCE_STATES.NO_EVENT
      ? CITY_UNAVAILABLE_REASONS.NO_COMMERCIAL_EVENT
      : null,
    currentDayMatchesTick,
    reportedDaySource,
    current,
    baseline,
    metrics,
    directions,
    ratingAvailability,
    serviceIncidentsDefinition: 'failedRides + cancelledRides',
    lowReviewsDefinition: 'histogram[0] + histogram[1] + histogram[2]',
    styleFidelity: styleFidelityFrom(opts),
    missionPlan: {
      state: CITY_MISSION_PLAN_STATES.NONE,
      xpGranted: 0,
    },
    xp: {
      debits: 0,
      credits: 0,
      negativeCredits: false,
    },
    historyScans: 0,
    historyRebuilds: 0,
    ledgerScans: 0,
    xpWrites: 0,
    xpLossMessages: 0,
  });
}

function directionWord(direction) {
  if (direction === CITY_DIRECTIONS.UP) return 'up';
  if (direction === CITY_DIRECTIONS.DOWN) return 'down';
  if (direction === CITY_DIRECTIONS.FLAT) return 'flat';
  return 'unknown';
}

function consequenceStyleLine(styleFidelity) {
  const mode = styleFidelity.controlMode ?? 'UNAVAILABLE';
  const comfort = styleFidelity.comfortTerm === null || styleFidelity.comfortTerm === undefined
    ? 'unavailable'
    : String(styleFidelity.comfortTerm);
  return `Style fidelity: control mode ${mode} · last review comfort term ${comfort}.`;
}

function consequenceMissionLine(missionPlan) {
  return `Mission plan: ${missionPlan.state} · xpGranted ${missionPlan.xpGranted}.`;
}

/**
 * Pure changed-plan projection for the consequence HUD. Returns null before
 * the first commercial event (the HUD stays hidden). Copy never contains the
 * forbidden -XP / loss / penalty / negative XP strings.
 */
export function buildCityConsequenceHudPlan(consequence) {
  if (!consequence || typeof consequence !== 'object') return null;
  const lines = [];
  if (consequence.state === CITY_CONSEQUENCE_STATES.COMPARABLE) {
    const current = consequence.current;
    const baseline = consequence.baseline;
    const m = consequence.metrics;
    const ratingNote = consequence.ratingAvailability === CITY_RATING_AVAILABILITY.AVAILABLE
      ? `mean rating ${directionWord(m.rating.direction)} (${current.meanRating} vs ${baseline.meanRating}; ratingSum ${current.ratingSum}/${current.reviewCount} vs ${baseline.ratingSum}/${baseline.reviewCount})`
      : `mean rating ${consequence.ratingAvailability} (current ${current.ratingState}${current.ratingReason ? ` ${current.ratingReason}` : ''}; previous ${baseline.ratingState}${baseline.ratingReason ? ` ${baseline.ratingReason}` : ''})`;
    lines.push(`Simulated day ${current.dayNumber ?? '?'} compared with the previous simulated day ${baseline.dayNumber ?? '?'}: revenue ${directionWord(m.revenue.direction)} (${formatMinorUnitsSda(m.revenue.current)} vs ${formatMinorUnitsSda(m.revenue.baseline)}) · completed rides ${directionWord(m.completedRides.direction)} (${m.completedRides.current ?? 'no data'} vs ${m.completedRides.baseline ?? 'no data'}) · service incidents ${directionWord(m.serviceIncidents.direction)} (${m.serviceIncidents.current ?? 'no data'} vs ${m.serviceIncidents.baseline ?? 'no data'}) · reviews ${directionWord(m.reviews.direction)} (${m.reviews.current ?? 'no data'} vs ${m.reviews.baseline ?? 'no data'}) · ${ratingNote} · low reviews 0-2 ${directionWord(m.lowReviews.direction)} (${m.lowReviews.current ?? 'no data'} vs ${m.lowReviews.baseline ?? 'no data'}).`);
  } else if (consequence.state === CITY_CONSEQUENCE_STATES.NO_BASELINE) {
    const current = consequence.current;
    if (current) {
      lines.push(`Simulated day ${current.dayNumber ?? '?'}: first simulated day with commercial data — no previous simulated day baseline, so no comparison is made. Revenue ${formatMinorUnitsSda(current.revenueMinorUnits)} · completed rides ${current.completedRides ?? 0} · service incidents ${current.serviceIncidents ?? 0} · mean rating ${exactRatingText(current.ratingSum, current.reviewCount, current.ratingState, current.ratingReason)} · low reviews 0-2 ${current.lowReviews ?? 0}.`);
    } else {
      lines.push('No previous simulated day baseline is available; no comparison is made.');
    }
  } else {
    const retained = consequence.current
      ? ` Last retained simulated day ${consequence.current.dayNumber ?? '?'} shown without comparison (${consequence.reportedDaySource}).`
      : '';
    lines.push(`Simulated day ${consequence.tick ? Math.floor(consequence.tick) : '?'}: no commercial event in the current simulated day, so no comparison is made.${retained}`);
  }
  lines.push(consequenceStyleLine(consequence.styleFidelity ?? styleFidelityFrom({})));
  lines.push(consequenceMissionLine(consequence.missionPlan ?? { state: CITY_MISSION_PLAN_STATES.NONE, xpGranted: 0 }));
  const text = lines.join(' ');
  return cloneFreeze({
    version: CITY_PANEL_VERSION,
    kind: 'CITY_CONSEQUENCE_HUD_PLAN',
    state: consequence.state,
    currentDayMatchesTick: consequence.currentDayMatchesTick === true,
    reportedDaySource: consequence.reportedDaySource,
    text,
    lines,
    current: consequence.current ?? null,
    baseline: consequence.baseline ?? null,
    metrics: consequence.metrics ?? null,
    directions: consequence.directions ?? null,
    ratingAvailability: consequence.ratingAvailability,
    styleFidelity: consequence.styleFidelity,
    missionPlan: consequence.missionPlan,
    xp: consequence.xp,
    historyScans: 0,
    historyRebuilds: 0,
    xpWrites: 0,
    xpLossMessages: 0,
  });
}

/* -------------------------------------------------------------------------- */
/* City dashboard projection                                                  */
/* -------------------------------------------------------------------------- */

function normalizeRidesInput(rideReadModel) {
  if (Array.isArray(rideReadModel)) return rideReadModel;
  if (!isPlainObject(rideReadModel)) return null;
  if (Array.isArray(rideReadModel.rides)) return rideReadModel.rides;
  if (Array.isArray(rideReadModel.listRides)) return rideReadModel.listRides;
  return null;
}

function projectRides(rideReadModel, ownerMounted, errorReason) {
  if (!ownerMounted) {
    return unavailable(errorReason || CITY_UNAVAILABLE_REASONS.NO_RIDE_LIFECYCLE_OWNER, {
      counts: null,
      activeRides: null,
      totalPlannedDistanceM: null,
      distance: unavailable(errorReason || CITY_UNAVAILABLE_REASONS.NO_RIDE_LIFECYCLE_OWNER),
    });
  }
  if (errorReason) {
    return unavailable(errorReason, {
      counts: null,
      activeRides: null,
      totalPlannedDistanceM: null,
      distance: unavailable(errorReason),
    });
  }
  const rides = normalizeRidesInput(rideReadModel);
  if (!rides) {
    return unavailable(CITY_UNAVAILABLE_REASONS.INVALID_READ_MODEL, {
      counts: null,
      activeRides: null,
      totalPlannedDistanceM: null,
      distance: unavailable(CITY_UNAVAILABLE_REASONS.INVALID_READ_MODEL),
    });
  }
  const activeStates = new Set(['TO_PICKUP', 'PICKUP', 'TO_DROPOFF', 'DROPOFF']);
  const counts = {
    total: rides.length,
    active: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    other: 0,
  };
  const activeRides = [];
  let distanceSum = 0;
  let routeKnownRides = 0;
  let missingRouteCount = 0;
  for (const ride of rides) {
    if (!isPlainObject(ride)) {
      missingRouteCount += 1;
      continue;
    }
    const state = typeof ride.state === 'string' ? ride.state : null;
    if (state && activeStates.has(state)) {
      counts.active += 1;
      activeRides.push(cloneFreeze({
        rideId: typeof ride.rideId === 'string' ? ride.rideId : null,
        taxiId: typeof ride.taxiId === 'string' ? ride.taxiId : null,
        state,
        assignmentId: typeof ride.assignmentId === 'string' ? ride.assignmentId : null,
        pickupZoneId: typeof ride.pickupZoneId === 'string' ? ride.pickupZoneId : null,
        dropoffZoneId: typeof ride.dropoffZoneId === 'string' ? ride.dropoffZoneId : null,
        updatedTick: intOrNull(ride.updatedTick),
      }));
    } else if (state === 'COMPLETED') counts.completed += 1;
    else if (state === 'FAILED') counts.failed += 1;
    else if (state === 'CANCELLED') counts.cancelled += 1;
    else counts.other += 1;
    const pickupDistance = finiteOrNull(ride.pickupRoute?.distanceM);
    const tripDistance = finiteOrNull(ride.tripRoute?.distanceM);
    if (pickupDistance !== null && pickupDistance >= 0 && tripDistance !== null && tripDistance >= 0) {
      distanceSum += pickupDistance + tripDistance;
      routeKnownRides += 1;
    } else {
      missingRouteCount += 1;
    }
  }
  const distanceCertified = missingRouteCount === 0;
  const distance = distanceCertified
    ? cloneFreeze({
      state: 'CERTIFIED',
      reason: null,
      plannedDistanceM: distanceSum,
      plannedDistanceMm: Math.round(distanceSum * 1000),
      coveredPlannedDistanceM: distanceSum,
      routeKnownRides,
      missingRouteCount: 0,
      source: 'RIDE_LIFECYCLE',
    })
    : cloneFreeze({
      state: 'NOT_CERTIFIED',
      reason: CITY_UNAVAILABLE_REASONS.ROUTE_DISTANCE_MISSING,
      plannedDistanceM: null,
      plannedDistanceMm: null,
      coveredPlannedDistanceM: distanceSum,
      routeKnownRides,
      missingRouteCount,
      source: 'RIDE_LIFECYCLE',
    });
  return cloneFreeze({
    state: CITY_OWNER_STATES.AVAILABLE,
    reason: null,
    counts,
    activeRides,
    totalPlannedDistanceM: distanceCertified ? distanceSum : null,
    distance,
  });
}

function projectDistance(distanceInput, ridesBlock, kpiReadModel, kpiAvailable) {
  if (distanceInput && isPlainObject(distanceInput)) {
    if (distanceInput.state === 'UNAVAILABLE') return cloneFreeze(distanceInput);
    return cloneFreeze({
      state: distanceInput.state === 'NOT_CERTIFIED' || distanceInput.certified === false
        ? 'NOT_CERTIFIED'
        : 'CERTIFIED',
      reason: distanceInput.reason ?? null,
      plannedDistanceM: finiteOrNull(distanceInput.plannedDistanceM ?? distanceInput.distanceM),
      plannedDistanceMm: intOrNull(distanceInput.plannedDistanceMm),
      coveredPlannedDistanceM: finiteOrNull(distanceInput.coveredPlannedDistanceM),
      routeKnownRides: intOrNull(distanceInput.routeKnownRides),
      missingRouteCount: intOrNull(distanceInput.missingRouteCount),
      source: typeof distanceInput.source === 'string' ? distanceInput.source : 'EXPLICIT_DISTANCE_OWNER',
    });
  }
  if (ridesBlock.state === CITY_OWNER_STATES.AVAILABLE && ridesBlock.distance) {
    return ridesBlock.distance;
  }
  if (kpiAvailable && kpiReadModel) {
    const currentMonth = kpiReadModel.currentMonth;
    if (isPlainObject(currentMonth) && currentMonth.state === 'AVAILABLE' && isPlainObject(currentMonth.service)) {
      const service = currentMonth.service;
      const terminalRides = intOrNull(currentMonth.terminalRides) ?? 0;
      const routeKnownRides = intOrNull(service.routeKnownRides) ?? 0;
      const plannedMm = intOrNull(service.plannedDistanceMm);
      const complete = plannedMm !== null && (terminalRides === 0 || routeKnownRides >= terminalRides);
      if (complete) {
        return cloneFreeze({
          state: 'CERTIFIED',
          reason: null,
          plannedDistanceM: finiteOrNull(service.plannedDistanceM)
            ?? (plannedMm !== null ? plannedMm / 1000 : null),
          plannedDistanceMm: plannedMm,
          coveredPlannedDistanceM: finiteOrNull(service.plannedDistanceM)
            ?? (plannedMm !== null ? plannedMm / 1000 : null),
          routeKnownRides,
          terminalRides,
          missingRouteCount: Math.max(0, terminalRides - routeKnownRides),
          source: 'KPI_SERVICE',
        });
      }
      return cloneFreeze({
        state: 'NOT_CERTIFIED',
        reason: CITY_UNAVAILABLE_REASONS.ROUTE_DISTANCE_MISSING,
        plannedDistanceM: null,
        plannedDistanceMm: null,
        coveredPlannedDistanceM: finiteOrNull(service.plannedDistanceM)
          ?? (plannedMm !== null ? plannedMm / 1000 : null),
        routeKnownRides,
        terminalRides,
        missingRouteCount: Math.max(0, terminalRides - routeKnownRides),
        source: 'KPI_SERVICE',
      });
    }
  }
  return unavailable(CITY_UNAVAILABLE_REASONS.NO_DISTANCE_OWNER);
}

function projectHealth(healthReport, ownerMounted, errorReason, blockFacts, blockFactsOwnerMounted) {
  const blockFactsBlock = blockFactsOwnerMounted
    ? cloneFreeze({
      state: CITY_OWNER_STATES.AVAILABLE,
      count: Array.isArray(blockFacts) ? blockFacts.length : (isPlainObject(blockFacts) ? intOrNull(blockFacts.count) ?? null : null),
      facts: Array.isArray(blockFacts)
        ? blockFacts.slice(0, 64).map((fact) => cloneFreeze(fact))
        : (Array.isArray(blockFacts?.facts) ? blockFacts.facts.slice(0, 64).map((fact) => cloneFreeze(fact)) : null),
      reason: null,
    })
    : unavailable(CITY_UNAVAILABLE_REASONS.NO_BLOCK_FACTS_OWNER, {
      count: null,
      facts: null,
    });
  if (!ownerMounted) {
    return unavailable(errorReason || CITY_UNAVAILABLE_REASONS.NO_FLEET_HEALTH_OWNER, {
      counts: null,
      blockedCount: null,
      blockedState: 'UNAVAILABLE',
      blockedReason: errorReason || CITY_UNAVAILABLE_REASONS.NO_FLEET_HEALTH_OWNER,
      blockFacts: blockFactsBlock,
    });
  }
  if (errorReason) {
    return unavailable(errorReason, {
      counts: null,
      blockedCount: null,
      blockedState: 'UNAVAILABLE',
      blockedReason: errorReason,
      blockFacts: blockFactsBlock,
    });
  }
  if (!isPlainObject(healthReport) || !isPlainObject(healthReport.counts)) {
    return unavailable(CITY_UNAVAILABLE_REASONS.INVALID_READ_MODEL, {
      counts: null,
      blockedCount: null,
      blockedState: 'UNAVAILABLE',
      blockedReason: CITY_UNAVAILABLE_REASONS.INVALID_READ_MODEL,
      blockFacts: blockFactsBlock,
    });
  }
  const counts = {
    AVAILABLE: intOrNull(healthReport.counts.AVAILABLE) ?? 0,
    BLOCKED: intOrNull(healthReport.counts.BLOCKED) ?? 0,
    DAMAGED: intOrNull(healthReport.counts.DAMAGED) ?? 0,
    OFFLINE: intOrNull(healthReport.counts.OFFLINE) ?? 0,
  };
  return cloneFreeze({
    state: CITY_OWNER_STATES.AVAILABLE,
    reason: null,
    counts,
    blockedCount: counts.BLOCKED,
    blockedState: CITY_OWNER_STATES.AVAILABLE,
    blockedReason: null,
    blockedIsRealZero: counts.BLOCKED === 0,
    trackedTaxis: intOrNull(healthReport.trackedTaxis),
    factIds: intOrNull(healthReport.factIds),
    journalEntries: intOrNull(healthReport.journalEntries),
    consistent: healthReport.consistent === true,
    violations: Array.isArray(healthReport.violations)
      ? healthReport.violations.slice(0, 64).map((item) => cloneFreeze(item))
      : [],
    blockFacts: blockFactsBlock,
  });
}

function projectIncidents(incidentInput, kpiReadModel, kpiAvailable, kpiErrorReason) {
  if (incidentInput !== undefined && incidentInput !== null) {
    if (isPlainObject(incidentInput) && incidentInput.state === CITY_OWNER_STATES.UNAVAILABLE) {
      return cloneFreeze({
        ...incidentInput,
        collisions: null,
        blockedSeconds: null,
      });
    }
    if (!isPlainObject(incidentInput)) {
      return unavailable(CITY_UNAVAILABLE_REASONS.INVALID_READ_MODEL, {
        collisions: null,
        blockedSeconds: null,
      });
    }
    const collisionsAvailable = incidentInput.collisionsState === 'AVAILABLE'
      || (incidentInput.collisions !== null && incidentInput.collisions !== undefined
        && !['UNAVAILABLE', 'NOT_CERTIFIED'].includes(incidentInput.state));
    const blockedAvailable = incidentInput.blockedState === 'AVAILABLE'
      || (incidentInput.blockedSeconds !== null && incidentInput.blockedSeconds !== undefined
        && !['UNAVAILABLE', 'NOT_CERTIFIED'].includes(incidentInput.state));
    const collisions = collisionsAvailable ? intOrNull(incidentInput.collisions) : null;
    const blockedSeconds = blockedAvailable ? finiteOrNull(incidentInput.blockedSeconds) : null;
    const available = collisions !== null || blockedSeconds !== null;
    return cloneFreeze({
      state: available ? CITY_OWNER_STATES.AVAILABLE : CITY_OWNER_STATES.UNAVAILABLE,
      reason: available ? null : (incidentInput.reason ?? CITY_UNAVAILABLE_REASONS.NO_INCIDENT_EVIDENCE),
      source: 'INCIDENT_READ_MODEL',
      collisions,
      collisionsState: collisions !== null ? CITY_OWNER_STATES.AVAILABLE : CITY_OWNER_STATES.UNAVAILABLE,
      collisionsReason: collisions !== null ? null : (incidentInput.collisionsReason ?? CITY_UNAVAILABLE_REASONS.NO_INCIDENT_EVIDENCE),
      collisionEvidenceReviews: intOrNull(incidentInput.collisionEvidenceReviews),
      blockedSeconds,
      blockedState: blockedSeconds !== null ? CITY_OWNER_STATES.AVAILABLE : CITY_OWNER_STATES.UNAVAILABLE,
      blockedReason: blockedSeconds !== null ? null : (incidentInput.blockedReason ?? CITY_UNAVAILABLE_REASONS.NO_INCIDENT_EVIDENCE),
      blockedEvidenceReviews: intOrNull(incidentInput.blockedEvidenceReviews),
    });
  }
  if (!kpiAvailable || !kpiReadModel) {
    return unavailable(kpiErrorReason || CITY_UNAVAILABLE_REASONS.NO_KPI_OWNER, {
      collisions: null,
      blockedSeconds: null,
      collisionsState: 'UNAVAILABLE',
      blockedState: 'UNAVAILABLE',
    });
  }
  const buckets = [kpiReadModel.currentDay, kpiReadModel.currentMonth].filter((bucket) => isPlainObject(bucket));
  for (const bucket of buckets) {
    if (!isPlainObject(bucket.service)) continue;
    const service = bucket.service;
    const collisionsAvailable = service.collisionsState === 'AVAILABLE';
    const blockedAvailable = service.blockedState === 'AVAILABLE';
    const collisions = collisionsAvailable ? intOrNull(service.collisions) : null;
    const blockedSeconds = blockedAvailable ? finiteOrNull(service.blockedSeconds) : null;
    const hasEvidence = collisions !== null || blockedSeconds !== null;
    if (!hasEvidence && bucket !== buckets[buckets.length - 1]) continue;
    return cloneFreeze({
      state: hasEvidence ? CITY_OWNER_STATES.AVAILABLE : CITY_OWNER_STATES.UNAVAILABLE,
      reason: hasEvidence
        ? null
        : (service.collisionsReason === 'NO_INCIDENT_EVIDENCE'
          ? CITY_UNAVAILABLE_REASONS.NO_INCIDENT_EVIDENCE
          : (service.blockedReason ?? CITY_UNAVAILABLE_REASONS.NO_INCIDENT_EVIDENCE)),
      source: 'KPI_SERVICE',
      collisions,
      collisionsState: collisionsAvailable ? CITY_OWNER_STATES.AVAILABLE : CITY_OWNER_STATES.UNAVAILABLE,
      collisionsReason: collisionsAvailable ? null : (service.collisionsReason ?? CITY_UNAVAILABLE_REASONS.NO_INCIDENT_EVIDENCE),
      collisionEvidenceReviews: intOrNull(service.collisionEvidenceReviews),
      blockedSeconds,
      blockedState: blockedAvailable ? CITY_OWNER_STATES.AVAILABLE : CITY_OWNER_STATES.UNAVAILABLE,
      blockedReason: blockedAvailable ? null : (service.blockedReason ?? CITY_UNAVAILABLE_REASONS.NO_INCIDENT_EVIDENCE),
      blockedEvidenceReviews: intOrNull(service.blockedEvidenceReviews),
    });
  }
  return unavailable(CITY_UNAVAILABLE_REASONS.NO_INCIDENT_EVIDENCE, {
    collisions: null,
    blockedSeconds: null,
    collisionsState: 'UNAVAILABLE',
    blockedState: 'UNAVAILABLE',
  });
}

function projectExposure(kpiReadModel, kpiAvailable, kpiErrorReason) {
  if (!kpiAvailable || !kpiReadModel) {
    return unavailable(kpiErrorReason || CITY_UNAVAILABLE_REASONS.NO_KPI_OWNER, {
      exposureSeconds: null,
      exposureTicks: null,
    });
  }
  const candidates = [
    ['MONTH', kpiReadModel.currentMonth],
    ['DAY', kpiReadModel.currentDay],
  ];
  let chosen = null;
  for (const [period, bucket] of candidates) {
    if (!isPlainObject(bucket) || bucket.state === 'NO_DATA') continue;
    if (bucket.exposureState === 'CERTIFIED' || bucket.exposureState === 'NOT_CERTIFIED') {
      chosen = [period, bucket];
      break;
    }
    if (!chosen && bucket.exposureState === 'NO_EXPOSURE') chosen = [period, bucket];
  }
  if (!chosen) return unavailable(CITY_UNAVAILABLE_REASONS.NO_DATA, {
    exposureSeconds: null,
    exposureTicks: null,
  });
  const [period, bucket] = chosen;
  if (bucket.exposureState === 'CERTIFIED') {
    return cloneFreeze({
      state: 'CERTIFIED',
      reason: null,
      source: `KPI_${period}`,
      exposureTicks: intOrNull(bucket.exposureTicks),
      exposureSeconds: finiteOrNull(bucket.exposureSeconds),
      uncertifiedTicks: 0,
      uncertifiedSeconds: 0,
      uncertifiedCount: 0,
    });
  }
  if (bucket.exposureState === 'NOT_CERTIFIED') {
    return cloneFreeze({
      state: 'NOT_CERTIFIED',
      reason: CITY_UNAVAILABLE_REASONS.NOT_CERTIFIED,
      source: `KPI_${period}`,
      exposureTicks: intOrNull(bucket.exposureTicks),
      exposureSeconds: finiteOrNull(bucket.exposureSeconds),
      uncertifiedTicks: intOrNull(bucket.exposureUncertifiedTicks),
      uncertifiedSeconds: finiteOrNull(bucket.exposureUncertifiedSeconds),
      uncertifiedCount: intOrNull(bucket.exposureUncertifiedCount),
    });
  }
  return unavailable(CITY_UNAVAILABLE_REASONS.NO_EXPOSURE, {
    source: `KPI_${period}`,
    exposureTicks: 0,
    exposureSeconds: 0,
  });
}

function projectEta(etaReadModel, ownerMounted, errorReason) {
  if (!ownerMounted) {
    return unavailable(errorReason || CITY_UNAVAILABLE_REASONS.NO_ETA_OWNER, {
      estimates: Object.freeze([]),
      count: null,
    });
  }
  if (errorReason) {
    return unavailable(errorReason, { estimates: Object.freeze([]), count: null });
  }
  let list = null;
  if (Array.isArray(etaReadModel)) list = etaReadModel;
  else if (isPlainObject(etaReadModel) && Array.isArray(etaReadModel.estimates)) list = etaReadModel.estimates;
  else if (isPlainObject(etaReadModel) && Array.isArray(etaReadModel.lastEstimates)) list = etaReadModel.lastEstimates;
  if (!list) return unavailable(CITY_UNAVAILABLE_REASONS.INVALID_READ_MODEL, { estimates: Object.freeze([]), count: null });
  const estimates = list.slice(0, 64).map((estimate) => cloneFreeze({
    rideId: typeof estimate?.rideId === 'string' ? estimate.rideId : null,
    state: estimate?.state ?? estimate?.status ?? null,
    status: estimate?.status ?? null,
    etaSeconds: finiteOrNull(estimate?.etaSeconds),
    etaMin: finiteOrNull(estimate?.etaMin),
    etaMax: finiteOrNull(estimate?.etaMax),
    remainingDistanceM: finiteOrNull(estimate?.remainingDistanceM),
    reason: estimate?.reason ?? null,
    tick: intOrNull(estimate?.tick),
  }));
  return cloneFreeze({
    state: CITY_OWNER_STATES.AVAILABLE,
    reason: estimates.length === 0 ? CITY_UNAVAILABLE_REASONS.NO_ETA_ESTIMATES : null,
    estimates,
    count: estimates.length,
  });
}

function projectPassengers(passengerFrame, ownerMounted, errorReason) {
  if (!ownerMounted || !isPlainObject(passengerFrame)) {
    return unavailable(errorReason || CITY_UNAVAILABLE_REASONS.NO_PASSENGER_OWNER, {
      phase: null,
      occupancy: null,
    });
  }
  return cloneFreeze({
    state: CITY_OWNER_STATES.AVAILABLE,
    reason: null,
    phase: typeof passengerFrame.phase === 'string' ? passengerFrame.phase : null,
    occupancy: intOrNull(passengerFrame.occupancy),
    passengerVisible: passengerFrame.passengerVisible === true,
    rideId: typeof passengerFrame.rideId === 'string' ? passengerFrame.rideId : null,
    taxiId: typeof passengerFrame.taxiId === 'string' ? passengerFrame.taxiId : null,
    markerSummary: typeof passengerFrame.markerSummary === 'string' ? passengerFrame.markerSummary : null,
    accessibleText: typeof passengerFrame.accessibleText === 'string' ? passengerFrame.accessibleText : null,
    reset: passengerFrame.reset === true,
    tick: intOrNull(passengerFrame.tick),
  });
}

/**
 * Pure city dashboard projection over already-read owner data. Missing owners
 * produce explicit UNAVAILABLE blocks with closed reasons; nothing is
 * recalculated from another domain and no ledger is created.
 */
export function projectCityDashboard(input = {}) {
  const source = isPlainObject(input) ? input : {};
  const tick = validTick(source.tick) ? source.tick : 0;
  const kpiOwnerMounted = source.kpiOwnerMounted ?? (source.kpiReadModel !== undefined && source.kpiReadModel !== null);
  const kpiErrorReason = typeof source.kpiErrorReason === 'string' ? source.kpiErrorReason : null;
  const kpiReadModel = source.kpiReadModel;
  const kpiAvailable = Boolean(kpiOwnerMounted && !kpiErrorReason && isPlainObject(kpiReadModel));
  let kpiBlock;
  if (!kpiOwnerMounted) kpiBlock = unavailable(CITY_UNAVAILABLE_REASONS.NO_KPI_OWNER);
  else if (kpiErrorReason) kpiBlock = unavailable(kpiErrorReason);
  else if (!kpiAvailable) kpiBlock = unavailable(CITY_UNAVAILABLE_REASONS.INVALID_READ_MODEL);
  else {
    kpiBlock = cloneFreeze({
      state: CITY_OWNER_STATES.AVAILABLE,
      reason: null,
      date: cloneFreeze(kpiReadModel.date ?? null),
      currentMonth: copyKpiBucket(kpiReadModel.currentMonth, 'MONTH'),
      currentDay: copyKpiBucket(kpiReadModel.currentDay, 'DAY'),
      cumulative: copyKpiBucket({
        ...(isPlainObject(kpiReadModel.cumulative) ? kpiReadModel.cumulative : {}),
        periodId: null,
      }, 'CUMULATIVE'),
      projection: isPlainObject(kpiReadModel.projection) ? cloneFreeze(kpiReadModel.projection) : null,
      historyScans: 0,
    });
  }

  const rideOwnerMounted = source.rideOwnerMounted ?? (source.rideReadModel !== undefined && source.rideReadModel !== null);
  const rideErrorReason = typeof source.rideErrorReason === 'string' ? source.rideErrorReason : null;
  const rides = projectRides(source.rideReadModel, rideOwnerMounted, rideErrorReason);
  const distance = projectDistance(source.distanceReadModel, rides, kpiReadModel, kpiAvailable);
  const healthOwnerMounted = source.healthOwnerMounted ?? (source.healthReport !== undefined && source.healthReport !== null);
  const healthErrorReason = typeof source.healthErrorReason === 'string' ? source.healthErrorReason : null;
  const health = projectHealth(
    source.healthReport,
    healthOwnerMounted,
    healthErrorReason,
    source.blockFacts,
    source.blockFactsOwnerMounted ?? (source.blockFacts !== undefined && source.blockFacts !== null),
  );
  const incidentExplicit = source.incidentOwnerMounted === true
    || (source.incidentReadModel !== undefined && source.incidentReadModel !== null);
  const incidentOwnerMounted = source.incidentOwnerMounted
    ?? (source.incidentReadModel !== undefined && source.incidentReadModel !== null);
  let incidents;
  if (incidentExplicit && typeof source.incidentErrorReason === 'string') {
    incidents = unavailable(source.incidentErrorReason, { collisions: null, blockedSeconds: null });
  } else if (incidentExplicit) {
    incidents = projectIncidents(source.incidentReadModel, kpiReadModel, kpiAvailable, kpiErrorReason);
  } else if (source.incidentOwnerMounted === false) {
    incidents = unavailable(source.incidentErrorReason || CITY_UNAVAILABLE_REASONS.NO_INCIDENT_OWNER, {
      collisions: null,
      blockedSeconds: null,
    });
  } else {
    incidents = projectIncidents(undefined, kpiReadModel, kpiAvailable, kpiErrorReason);
  }
  const exposure = projectExposure(kpiReadModel, kpiAvailable, kpiErrorReason);
  const etaOwnerMounted = source.etaOwnerMounted ?? (source.etaReadModel !== undefined && source.etaReadModel !== null);
  const eta = projectEta(source.etaReadModel, etaOwnerMounted, typeof source.etaErrorReason === 'string' ? source.etaErrorReason : null);
  const passengerOwnerMounted = source.passengerOwnerMounted ?? (source.passengerFrame !== undefined && source.passengerFrame !== null);
  const passengers = projectPassengers(
    source.passengerFrame,
    passengerOwnerMounted,
    typeof source.passengerErrorReason === 'string' ? source.passengerErrorReason : null,
  );
  const consequence = kpiAvailable
    ? projectCityConsequenceFeedback(kpiReadModel, {
      tick,
      controlMode: source.controlMode,
      lastReview: source.lastReview,
    })
    : null;
  const consequenceStatus = !kpiAvailable
    ? unavailable(kpiErrorReason || CITY_UNAVAILABLE_REASONS.NO_KPI_OWNER)
    : (consequence === null
      ? {
        ...unavailable(CITY_UNAVAILABLE_REASONS.NO_COMMERCIAL_EVENT),
        consequenceState: CITY_CONSEQUENCE_STATES.NO_EVENT,
      }
      : cloneFreeze({ state: CITY_OWNER_STATES.AVAILABLE, reason: null, consequenceState: consequence.state }));

  return cloneFreeze({
    ok: true,
    version: CITY_PANEL_VERSION,
    kind: 'CITY_DASHBOARD_PROJECTION',
    tick,
    kpi: kpiBlock,
    rides,
    distance,
    health,
    incidents,
    exposure,
    eta,
    passengers,
    consequence,
    consequenceStatus,
    styleFidelity: styleFidelityFrom({
      controlMode: source.controlMode,
      lastReview: source.lastReview,
    }),
    missionPlan: {
      state: CITY_MISSION_PLAN_STATES.NONE,
      xpGranted: 0,
    },
    xp: {
      debits: 0,
      credits: 0,
      negativeCredits: false,
    },
    historyScans: 0,
    historyRebuilds: 0,
    ledgerScans: 0,
    xpWrites: 0,
    xpLossMessages: 0,
    sideEffects: {
      xpWrites: 0,
      xpDebits: 0,
      xpCredits: 0,
      negativeCredits: false,
      profileWrites: 0,
      learningJobs: 0,
      ledgerWrites: 0,
    },
  });
}

/* -------------------------------------------------------------------------- */
/* UI service                                                                 */
/* -------------------------------------------------------------------------- */

function safeOwnerCall(owner, method, fallbackReason) {
  if (!owner) return { mounted: false, value: null, reason: null };
  if (typeof owner[method] !== 'function') return { mounted: true, value: null, reason: CITY_UNAVAILABLE_REASONS.INVALID_READ_MODEL };
  try {
    return { mounted: true, value: owner[method](), reason: null };
  } catch (error) {
    return {
      mounted: true,
      value: null,
      reason: typeof error?.reason === 'string' ? error.reason : fallbackReason,
    };
  }
}

export function createCityUiService(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createCityUiService requires an options object');
  const getTick = typeof options.getTick === 'function' ? options.getTick : () => 0;
  const counters = {
    reads: 0,
    consequenceReads: 0,
    errors: 0,
    lastFailure: null,
  };

  function resolveTick(value) {
    if (validTick(value)) return value;
    const fromHost = getTick();
    return validTick(fromHost) ? fromHost : 0;
  }

  function readControlMode() {
    if (typeof options.getControlMode === 'function') {
      try {
        return options.getControlMode();
      } catch {
        return null;
      }
    }
    return options.controlMode;
  }

  function readLastReview() {
    if (typeof options.getLastReview === 'function') {
      try {
        return options.getLastReview();
      } catch {
        return null;
      }
    }
    return options.lastReview ?? null;
  }

  function readKpi(tick) {
    if (!options.kpi) return { mounted: false, value: null, reason: null };
    if (typeof options.kpi.readModel !== 'function') {
      return { mounted: true, value: null, reason: CITY_UNAVAILABLE_REASONS.INVALID_READ_MODEL };
    }
    try {
      return {
        mounted: true,
        value: options.kpi.readModel({
          tick,
          months: CITY_PANEL_DEFAULT_MONTH_WINDOW,
          days: CITY_PANEL_DEFAULT_DAY_WINDOW,
        }),
        reason: null,
      };
    } catch (error) {
      return {
        mounted: true,
        value: null,
        reason: typeof error?.reason === 'string' ? error.reason : CITY_UNAVAILABLE_REASONS.READ_FAILED,
      };
    }
  }

  function readHealth() {
    if (options.fleetHealth) return safeOwnerCall(options.fleetHealth, 'report', CITY_UNAVAILABLE_REASONS.READ_FAILED);
    if (options.fleetActors) {
      if (typeof options.fleetActors.healthReport === 'function') {
        return safeOwnerCall(options.fleetActors, 'healthReport', CITY_UNAVAILABLE_REASONS.READ_FAILED);
      }
      if (typeof options.fleetActors.report === 'function') {
        const result = safeOwnerCall(options.fleetActors, 'report', CITY_UNAVAILABLE_REASONS.READ_FAILED);
        return { ...result, value: result.value?.health ?? null };
      }
      return { mounted: true, value: null, reason: CITY_UNAVAILABLE_REASONS.INVALID_READ_MODEL };
    }
    return { mounted: false, value: null, reason: null };
  }

  function readRides() {
    if (!options.rideLifecycle) return { mounted: false, value: null, reason: null };
    if (typeof options.rideLifecycle.listRides === 'function') {
      return safeOwnerCall(options.rideLifecycle, 'listRides', CITY_UNAVAILABLE_REASONS.READ_FAILED);
    }
    if (typeof options.rideLifecycle.readModel === 'function') {
      return safeOwnerCall(options.rideLifecycle, 'readModel', CITY_UNAVAILABLE_REASONS.READ_FAILED);
    }
    return { mounted: true, value: null, reason: CITY_UNAVAILABLE_REASONS.INVALID_READ_MODEL };
  }

  function readEta() {
    if (!options.eta) return { mounted: false, value: null, reason: null };
    if (typeof options.eta.lastEstimates === 'function') {
      return safeOwnerCall(options.eta, 'lastEstimates', CITY_UNAVAILABLE_REASONS.READ_FAILED);
    }
    if (typeof options.eta.readModel === 'function') {
      return safeOwnerCall(options.eta, 'readModel', CITY_UNAVAILABLE_REASONS.READ_FAILED);
    }
    if (Array.isArray(options.eta)) return { mounted: true, value: options.eta, reason: null };
    return { mounted: true, value: null, reason: CITY_UNAVAILABLE_REASONS.INVALID_READ_MODEL };
  }

  function readPassengers() {
    if (!options.passengers) return { mounted: false, value: null, reason: null };
    if (typeof options.passengers.frame === 'function') {
      return safeOwnerCall(options.passengers, 'frame', CITY_UNAVAILABLE_REASONS.READ_FAILED);
    }
    return { mounted: true, value: null, reason: CITY_UNAVAILABLE_REASONS.INVALID_READ_MODEL };
  }

  function readBlockFacts() {
    if (!options.blockFacts) return { mounted: false, value: null, reason: null };
    if (Array.isArray(options.blockFacts)) return { mounted: true, value: options.blockFacts, reason: null };
    if (typeof options.blockFacts.list === 'function') {
      return safeOwnerCall(options.blockFacts, 'list', CITY_UNAVAILABLE_REASONS.READ_FAILED);
    }
    if (typeof options.blockFacts.readModel === 'function') {
      return safeOwnerCall(options.blockFacts, 'readModel', CITY_UNAVAILABLE_REASONS.READ_FAILED);
    }
    return { mounted: true, value: null, reason: CITY_UNAVAILABLE_REASONS.INVALID_READ_MODEL };
  }

  function gather(tick) {
    const kpiResult = readKpi(tick);
    const healthResult = readHealth();
    const ridesResult = readRides();
    const etaResult = readEta();
    const passengersResult = readPassengers();
    const blockFactsResult = readBlockFacts();
    const incidentOwnerMounted = Boolean(options.incidents || options.incidentReadModel);
    const incidentResult = options.incidents
      ? safeOwnerCall(options.incidents, 'readModel', CITY_UNAVAILABLE_REASONS.READ_FAILED)
      : { mounted: Boolean(options.incidentReadModel), value: options.incidentReadModel ?? null, reason: null };
    return {
      tick,
      kpiOwnerMounted: kpiResult.mounted,
      kpiReadModel: kpiResult.value,
      kpiErrorReason: kpiResult.reason,
      healthOwnerMounted: healthResult.mounted,
      healthReport: healthResult.value,
      healthErrorReason: healthResult.reason,
      rideOwnerMounted: ridesResult.mounted,
      rideReadModel: ridesResult.value,
      rideErrorReason: ridesResult.reason,
      etaOwnerMounted: etaResult.mounted,
      etaReadModel: etaResult.value,
      etaErrorReason: etaResult.reason,
      passengerOwnerMounted: passengersResult.mounted,
      passengerFrame: passengersResult.value,
      passengerErrorReason: passengersResult.reason,
      blockFactsOwnerMounted: blockFactsResult.mounted,
      blockFacts: blockFactsResult.value,
      incidentOwnerMounted,
      incidentReadModel: incidentResult.value,
      incidentErrorReason: incidentResult.reason,
      controlMode: readControlMode(),
      lastReview: readLastReview(),
    };
  }

  function read(readOptions = {}) {
    const opts = isPlainObject(readOptions) ? readOptions : {};
    const tick = resolveTick(opts.tick);
    counters.reads += 1;
    try {
      const projection = projectCityDashboard(gather(tick));
      return projection;
    } catch (error) {
      counters.errors += 1;
      const reason = typeof error?.reason === 'string' ? error.reason : null;
      const message = typeof error?.message === 'string' ? error.message : String(error);
      counters.lastFailure = { tick, reason, message };
      return cloneFreeze({
        ok: false,
        version: CITY_PANEL_VERSION,
        kind: 'CITY_DASHBOARD_PROJECTION',
        code: CITY_UI_CODES.READ_FAILED,
        reason,
        message,
        tick,
        historyScans: 0,
        xpWrites: 0,
      });
    }
  }

  function readConsequence(readOptions = {}) {
    const opts = isPlainObject(readOptions) ? readOptions : {};
    const tick = resolveTick(opts.tick);
    counters.consequenceReads += 1;
    if (!options.kpi) {
      return cloneFreeze({
        ok: true,
        version: CITY_PANEL_VERSION,
        kind: 'CITY_CONSEQUENCE_READ',
        tick,
        consequence: null,
        plan: null,
        consequenceStatus: unavailable(CITY_UNAVAILABLE_REASONS.NO_KPI_OWNER),
        historyScans: 0,
        historyRebuilds: 0,
        ledgerScans: 0,
        xpLossMessages: 0,
        xpWrites: 0,
      });
    }
    const kpiResult = readKpi(tick);
    if (!kpiResult.value) {
      counters.errors += 1;
      const reason = kpiResult.reason || CITY_UNAVAILABLE_REASONS.NO_KPI_OWNER;
      counters.lastFailure = { tick, reason, message: 'KPI read model unavailable' };
      return cloneFreeze({
        ok: false,
        version: CITY_PANEL_VERSION,
        kind: 'CITY_CONSEQUENCE_READ',
        code: CITY_UI_CODES.READ_FAILED,
        reason,
        message: 'KPI read model unavailable for consequence feedback',
        tick,
        consequence: null,
        plan: null,
        consequenceStatus: unavailable(reason),
        historyScans: 0,
        historyRebuilds: 0,
        ledgerScans: 0,
        xpLossMessages: 0,
        xpWrites: 0,
      });
    }
    try {
      const consequence = projectCityConsequenceFeedback(kpiResult.value, {
        tick,
        controlMode: readControlMode(),
        lastReview: readLastReview(),
      });
      const plan = buildCityConsequenceHudPlan(consequence);
      return cloneFreeze({
        ok: true,
        version: CITY_PANEL_VERSION,
        kind: 'CITY_CONSEQUENCE_READ',
        tick,
        consequence,
        plan,
        consequenceStatus: consequence === null
          ? {
            ...unavailable(CITY_UNAVAILABLE_REASONS.NO_COMMERCIAL_EVENT),
            consequenceState: CITY_CONSEQUENCE_STATES.NO_EVENT,
          }
          : { state: CITY_OWNER_STATES.AVAILABLE, reason: null, consequenceState: consequence.state },
        historyScans: 0,
        historyRebuilds: 0,
        ledgerScans: 0,
        xpLossMessages: 0,
        xpWrites: 0,
      });
    } catch (error) {
      counters.errors += 1;
      const reason = typeof error?.reason === 'string' ? error.reason : CITY_UNAVAILABLE_REASONS.READ_FAILED;
      const message = typeof error?.message === 'string' ? error.message : String(error);
      counters.lastFailure = { tick, reason, message };
      return cloneFreeze({
        ok: false,
        version: CITY_PANEL_VERSION,
        kind: 'CITY_CONSEQUENCE_READ',
        code: CITY_UI_CODES.READ_FAILED,
        reason,
        message,
        tick,
        consequence: null,
        plan: null,
        consequenceStatus: unavailable(reason),
        historyScans: 0,
        historyRebuilds: 0,
        ledgerScans: 0,
        xpLossMessages: 0,
        xpWrites: 0,
      });
    }
  }

  function stats() {
    return cloneFreeze({
      version: CITY_PANEL_VERSION,
      reads: counters.reads,
      consequenceReads: counters.consequenceReads,
      errors: counters.errors,
      lastFailure: counters.lastFailure ? { ...counters.lastFailure } : null,
      historyScans: 0,
      historyRebuilds: 0,
      ledgerScans: 0,
      xpWrites: 0,
      xpLossMessages: 0,
    });
  }

  return Object.freeze({
    version: CITY_PANEL_VERSION,
    read,
    readConsequence,
    stats,
    historyScans: 0,
    historyRebuilds: 0,
    xpWrites: 0,
    xpLossMessages: 0,
  });
}

/* -------------------------------------------------------------------------- */
/* Accessible City dashboard dialog                                           */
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

function ownerLine(label, block) {
  if (!block) return `${label}: UNAVAILABLE`;
  if (block.state === CITY_OWNER_STATES.UNAVAILABLE) {
    return `${label}: UNAVAILABLE [${block.reason ?? CITY_UNAVAILABLE_REASONS.NO_DATA}]`;
  }
  return `${label}: AVAILABLE`;
}

function addSection(doc, root, key, title, lines, attrs = {}) {
  const section = createNode(doc, 'section', {
    id: `city-section-${key}`,
    className: 'city-section',
    attrs: {
      'data-city-section': key,
      ...attrs,
    },
  });
  section.appendChild(createNode(doc, 'h3', {
    className: 'city-section-title',
    text: title,
  }));
  for (const line of lines) {
    section.appendChild(createNode(doc, 'p', {
      className: typeof line === 'string' ? 'city-line' : 'city-line',
      text: typeof line === 'string' ? line : line.text,
      ...(typeof line === 'object' && line.attrs ? { attrs: line.attrs } : {}),
    }));
  }
  root.appendChild(section);
  return section;
}

function renderCityProjection(projection, ui) {
  const doc = ui.doc;
  ui.clear();
  if (!projection || projection.ok !== true) {
    const reason = projection?.reason ?? projection?.code ?? 'READ_FAILED';
    ui.setStatus(`${CITY_UI_CODES.READ_FAILED} — ${reason}${projection?.message ? `: ${projection.message}` : ''}`);
    ui.add(createNode(doc, 'p', {
      id: 'city-unavailable',
      className: 'city-empty',
      text: `City dashboard unavailable (${reason}). Missing owners stay UNAVAILABLE; no values are invented.`,
    }));
    return;
  }
  const summary = createNode(doc, 'section', {
    id: 'city-summary',
    className: 'city-section',
    attrs: {
      'data-city-section': 'summary',
      'data-history-scans': String(projection.historyScans),
      'data-history-rebuilds': String(projection.historyRebuilds),
      'data-xp-writes': String(projection.xpWrites),
      'data-history-rebuilds': String(projection.historyRebuilds),
      'data-copy-issues': String(projection.xpLossMessages),
      'data-tick': String(projection.tick),
    },
  });
  summary.appendChild(createNode(doc, 'h3', { className: 'city-section-title', text: 'Simulated city overview' }));
  const kpi = projection.kpi;
  if (kpi.state === CITY_OWNER_STATES.UNAVAILABLE) {
    summary.appendChild(createNode(doc, 'p', {
      className: 'city-line',
      text: ownerLine('KPI', kpi),
      attrs: { 'data-city-owner': 'kpi', 'data-owner-state': kpi.state, 'data-owner-reason': kpi.reason ?? '' },
    }));
  } else {
    const day = kpi.currentDay;
    const month = kpi.currentMonth;
    summary.appendChild(createNode(doc, 'p', {
      className: 'city-line',
      text: `KPI: AVAILABLE · simulated day ${day.dayNumber ?? '?'} (day ${day.dayOfMonth ?? day.day ?? '?'} of simulated month ${month.monthNumber ?? '?'}) · simulated month ${month.monthNumber ?? '?'}`,
      attrs: { 'data-city-owner': 'kpi', 'data-owner-state': 'AVAILABLE', 'data-owner-reason': '' },
    }));
    summary.appendChild(createNode(doc, 'p', {
      className: 'city-line',
      text: `Simulated day: state ${day.state} · revenue ${day.hasData ? formatMinorUnitsSda(day.revenueMinorUnits) : 'no data'} · terminal rides ${day.hasData ? day.terminalRides : 'no data'} · reviews ${day.hasData ? day.reviewCount : 'no data'} · mean rating ${exactRatingText(day.ratingSum, day.reviewCount, day.ratingState, day.ratingReason)}`,
    }));
    summary.appendChild(createNode(doc, 'p', {
      className: 'city-line',
      text: `Simulated month: state ${month.state}${month.partial ? ' PARTIAL' : ''} · revenue ${month.hasData ? formatMinorUnitsSda(month.revenueMinorUnits) : 'no data'} · terminal rides ${month.hasData ? month.terminalRides : 'no data'} · mean rating ${exactRatingText(month.ratingSum, month.reviewCount, month.ratingState, month.ratingReason)}`,
    }));
  }
  summary.appendChild(createNode(doc, 'p', {
    className: 'city-line',
    text: `Structural: historyScans ${projection.historyScans} · historyRebuilds ${projection.historyRebuilds} · ledgerWrites 0 · xp writes ${projection.xpWrites} · xp debits ${projection.xp.debits} · xp credits ${projection.xp.credits} · negativeCredits ${projection.xp.negativeCredits} · mission plan ${projection.missionPlan.state} xpGranted ${projection.missionPlan.xpGranted}`,
  }));
  ui.add(summary);

  addSection(doc, ui.body, 'rides', 'Rides, distance and exposure', [
    {
      text: ownerLine('Rides', projection.rides),
      attrs: { 'data-city-owner': 'rides', 'data-owner-state': projection.rides.state, 'data-owner-reason': projection.rides.reason ?? '' },
    },
    projection.rides.state === 'AVAILABLE'
      ? `Rides: total ${projection.rides.counts.total} · active ${projection.rides.counts.active} · completed ${projection.rides.counts.completed} · failed ${projection.rides.counts.failed} · cancelled ${projection.rides.counts.cancelled} · active rides ${projection.rides.activeRides.length}`
      : 'Rides: unavailable — no counts are invented.',
    projection.distance.state === 'CERTIFIED'
      ? `Planned route distance: CERTIFIED · ${formatDistanceM(projection.distance.plannedDistanceM)} from ${projection.distance.routeKnownRides ?? 0} real planned ride route(s) · source ${projection.distance.source}`
      : projection.distance.state === 'NOT_CERTIFIED'
        ? `Planned route distance: NOT_CERTIFIED [${projection.distance.reason ?? 'ROUTE_DISTANCE_MISSING'}] · covered ${formatDistanceM(projection.distance.coveredPlannedDistanceM)} · missing routes ${projection.distance.missingRouteCount ?? 'unknown'}`
        : `Planned route distance: UNAVAILABLE [${projection.distance.reason ?? 'NO_DISTANCE_OWNER'}]`,
    projection.exposure.state === 'CERTIFIED'
      ? `Exposure: CERTIFIED · ${formatExposureSeconds(projection.exposure.exposureSeconds)} (${projection.exposure.exposureTicks ?? 0} ticks, source ${projection.exposure.source})`
      : projection.exposure.state === 'NOT_CERTIFIED'
        ? `Exposure: NOT_CERTIFIED [${projection.exposure.reason ?? 'NOT_CERTIFIED'}] · ${formatExposureSeconds(projection.exposure.exposureSeconds)} certified · ${formatExposureSeconds(projection.exposure.uncertifiedSeconds)} uncertified (${projection.exposure.uncertifiedCount ?? 0} truncated/uncertified interval(s))`
        : `Exposure: UNAVAILABLE [${projection.exposure.reason ?? 'NO_EXPOSURE'}]`,
  ]);

  addSection(doc, ui.body, 'health', 'Fleet health and blocked taxis', [
    {
      text: ownerLine('Fleet health', projection.health),
      attrs: { 'data-city-owner': 'health', 'data-owner-state': projection.health.state, 'data-owner-reason': projection.health.reason ?? '' },
    },
    projection.health.state === 'AVAILABLE'
      ? `Health counts: AVAILABLE ${projection.health.counts.AVAILABLE} · BLOCKED ${projection.health.counts.BLOCKED} · DAMAGED ${projection.health.counts.DAMAGED} · OFFLINE ${projection.health.counts.OFFLINE} · tracked ${projection.health.trackedTaxis ?? 'unknown'} · journal ${projection.health.journalEntries ?? 'unknown'} · consistent ${projection.health.consistent}`
      : 'Health counts: unavailable — blocked count is not fabricated as zero.',
    `Blocked count: ${projection.health.blockedCount === null || projection.health.blockedCount === undefined ? 'UNAVAILABLE' : projection.health.blockedCount} · state ${projection.health.blockedState}${projection.health.blockedReason ? ` [${projection.health.blockedReason}]` : ''}${projection.health.blockedIsRealZero ? ' · real zero with no active blocked taxi' : ''}`,
    `Block facts: ${projection.health.blockFacts.state === 'UNAVAILABLE' ? `UNAVAILABLE [${projection.health.blockFacts.reason}]` : `${projection.health.blockFacts.state} (${projection.health.blockFacts.count ?? projection.health.blockFacts.facts?.length ?? 0} explicit fact(s))`}`,
  ]);

  addSection(doc, ui.body, 'incidents', 'Incidents and blocked seconds', [
    {
      text: ownerLine('Incident evidence', projection.incidents),
      attrs: { 'data-city-owner': 'incidents', 'data-owner-state': projection.incidents.state, 'data-owner-reason': projection.incidents.reason ?? '' },
    },
    `Collisions: ${projection.incidents.collisions === null || projection.incidents.collisions === undefined ? `UNAVAILABLE [${projection.incidents.collisionsReason ?? projection.incidents.reason ?? 'NO_INCIDENT_EVIDENCE'}]` : projection.incidents.collisions} · collision evidence reviews ${projection.incidents.collisionEvidenceReviews ?? 'unavailable'}`,
    `Blocked seconds: ${projection.incidents.blockedSeconds === null || projection.incidents.blockedSeconds === undefined ? `UNAVAILABLE [${projection.incidents.blockedReason ?? projection.incidents.reason ?? 'NO_INCIDENT_EVIDENCE'}]` : projection.incidents.blockedSeconds} · blocked evidence reviews ${projection.incidents.blockedEvidenceReviews ?? 'unavailable'}`,
  ]);

  addSection(doc, ui.body, 'eta', 'ETA and passengers', [
    {
      text: ownerLine('ETA owner', projection.eta),
      attrs: { 'data-city-owner': 'eta', 'data-owner-state': projection.eta.state, 'data-owner-reason': projection.eta.reason ?? '' },
    },
    projection.eta.state === 'AVAILABLE'
      ? `ETA estimates: ${projection.eta.count}${projection.eta.reason ? ` [${projection.eta.reason}]` : ''}${projection.eta.estimates.length ? ` · ${projection.eta.estimates.map((estimate) => `${estimate.rideId ?? 'unknown'} ${estimate.status ?? estimate.state ?? 'unknown'} eta ${estimate.etaSeconds ?? 'n/a'} s`).join(' | ')}` : ''}`
      : 'ETA estimates: unavailable — no zero-second placeholder is shown.',
    {
      text: ownerLine('Passenger read model', projection.passengers),
      attrs: { 'data-city-owner': 'passengers', 'data-owner-state': projection.passengers.state, 'data-owner-reason': projection.passengers.reason ?? '' },
    },
    projection.passengers.state === 'AVAILABLE'
      ? `Passenger phase: ${projection.passengers.phase ?? 'NONE'} · occupancy ${projection.passengers.occupancy ?? 0} · visible ${projection.passengers.passengerVisible} · ${projection.passengers.accessibleText ?? projection.passengers.markerSummary ?? ''}`
      : 'Passenger phase: unavailable.',
  ]);

  const consequence = projection.consequence;
  addSection(doc, ui.body, 'consequence', 'Day-over-day consequence feedback', [
    {
      text: projection.consequenceStatus.state === CITY_OWNER_STATES.UNAVAILABLE
        ? ownerLine('Consequence', projection.consequenceStatus)
        : `Consequence: AVAILABLE · state ${consequence.state} · currentDayMatchesTick ${consequence.currentDayMatchesTick} (${consequence.reportedDaySource})`,
      attrs: {
        'data-city-owner': 'consequence',
        'data-owner-state': projection.consequenceStatus.state,
        'data-owner-reason': projection.consequenceStatus.reason ?? '',
        'data-consequence-state': consequence?.state ?? projection.consequenceStatus.state ?? '',
        'data-current-day-matches-tick': consequence ? String(consequence.currentDayMatchesTick) : 'false',
      },
    },
    consequence
      ? `Current simulated day: ${consequence.current ? `day ${consequence.current.dayNumber ?? '?'} · state ${consequence.current.state} · revenue ${formatMinorUnitsSda(consequence.current.revenueMinorUnits)} · completed ${consequence.current.completedRides ?? 0} · failed ${consequence.current.failedRides ?? 0} · cancelled ${consequence.current.cancelledRides ?? 0} · reviews ${consequence.current.reviewCount ?? 0} · ratingSum ${consequence.current.ratingSum ?? 0} · mean ${exactRatingText(consequence.current.ratingSum, consequence.current.reviewCount, consequence.current.ratingState, consequence.current.ratingReason)} · service incidents ${consequence.current.serviceIncidents ?? 0} · low reviews 0-2 ${consequence.current.lowReviews ?? 0}` : 'no data'}`
      : 'No commercial event yet — no comparison is invented.',
    consequence && consequence.baseline
      ? `Previous simulated day: ${consequence.baseline.dayNumber ?? '?'} · revenue ${formatMinorUnitsSda(consequence.baseline.revenueMinorUnits)} · completed ${consequence.baseline.completedRides ?? 0} · failed ${consequence.baseline.failedRides ?? 0} · cancelled ${consequence.baseline.cancelledRides ?? 0} · reviews ${consequence.baseline.reviewCount ?? 0} · ratingSum ${consequence.baseline.ratingSum ?? 0} · mean ${exactRatingText(consequence.baseline.ratingSum, consequence.baseline.reviewCount, consequence.baseline.ratingState, consequence.baseline.ratingReason)} · service incidents ${consequence.baseline.serviceIncidents ?? 0} · low reviews 0-2 ${consequence.baseline.lowReviews ?? 0}`
      : `Previous simulated day baseline: ${consequence ? consequence.state : 'NO_EVENT'} (no comparison invented).`,
    consequence
      ? `Directions: revenue ${consequence.directions.revenue} · completed rides ${consequence.directions.completedRides} · service incidents ${consequence.directions.serviceIncidents} · reviews ${consequence.directions.reviews} · rating ${consequence.directions.rating} (${consequence.ratingAvailability}) · low reviews 0-2 ${consequence.directions.lowReviews}`
      : 'Directions: none',
    `Style fidelity: control mode ${projection.styleFidelity.controlMode ?? `UNAVAILABLE [${projection.styleFidelity.controlModeReason}]`} · last review comfort term ${projection.styleFidelity.comfortTerm ?? `unavailable [${projection.styleFidelity.comfortTermSource}]`}`,
    `XP structural read model: debits ${projection.xp.debits} · credits ${projection.xp.credits} · negativeCredits ${projection.xp.negativeCredits} · historyRebuilds ${projection.historyRebuilds} · copyIssues ${projection.xpLossMessages}`,
  ]);
}

export function createCityPanel(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createCityPanel requires { host, service }');
  const { host, service } = options;
  if (!host || typeof host.createPanel !== 'function') {
    throw new TypeError('createCityPanel requires a panel host (createPanel)');
  }
  if (!service || typeof service.read !== 'function' || typeof service.stats !== 'function') {
    throw new TypeError('createCityPanel requires the city UI service');
  }
  const state = { reads: 0, renders: 0 };
  const panel = host.createPanel({
    id: typeof options.id === 'string' && options.id ? options.id : CITY_PANEL_ID,
    title: 'City dashboard',
    description: 'Read-only city dashboard projecting real ride, fleet health, incident, exposure and ETA read models and exact current-vs-previous simulated day consequence feedback. Unavailable owners report UNAVAILABLE with closed reasons and never zero.',
    trigger: {
      label: 'City',
      id: 'city-trigger',
      className: 'panel-trigger city-trigger',
      ...(options.triggerParent ? { parent: options.triggerParent } : {}),
    },
    read: (args) => {
      state.reads += 1;
      return service.read({
        tick: args && args.tick !== undefined && args.tick !== null ? args.tick : undefined,
      });
    },
    render: (projection, ui) => {
      state.renders += 1;
      renderCityProjection(projection, ui);
    },
  });
  return Object.freeze({
    version: CITY_PANEL_VERSION,
    id: panel.id,
    panel,
    service,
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
        historyScans: 0,
        historyRebuilds: 0,
        xpLossMessages: 0,
        globalListeners: 0,
      });
    },
    dispose() {
      return panel.dispose();
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Consequence HUD                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Mount the single consequence status strip. It stays hidden before the first
 * commercial event, reads at most at 10 Hz (12 ticks) while active, updates only
 * when the projected plan text/state changes, adds zero listeners, and exposes
 * structural zero historyRebuilds/xpLossMessages.
 */
export function createConsequenceHud(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createConsequenceHud requires an options object');
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.createElement !== 'function') {
    throw new TypeError('createConsequenceHud requires a document');
  }
  const parent = options.parent || doc.body;
  if (!parent || typeof parent.appendChild !== 'function') {
    throw new TypeError('createConsequenceHud requires a parent element');
  }
  const service = options.service || null;
  const readFn = typeof options.read === 'function'
    ? options.read
    : (service && typeof service.readConsequence === 'function'
      ? (tick) => service.readConsequence({ tick })
      : (service && typeof service.read === 'function'
        ? (tick) => service.read({ tick })
        : null));
  if (typeof readFn !== 'function') {
    throw new TypeError('createConsequenceHud requires a readConsequence service/read function');
  }
  const id = typeof options.id === 'string' && options.id ? options.id : CITY_CONSEQUENCE_HUD_ID;
  const isActiveGetter = typeof options.isActive === 'function' ? options.isActive : null;
  let activeState = options.active === undefined ? true : Boolean(options.active);
  const getTick = typeof options.getTick === 'function' ? options.getTick : null;
  let disposed = false;
  let lastTick = null;
  let lastPlanSignature = '';
  let lastHidden = true;

  const element = createNode(doc, 'div', {
    id,
    className: 'consequence-hud',
    attrs: {
      role: 'status',
      'aria-live': 'polite',
      'aria-atomic': 'true',
      'aria-label': 'City consequence feedback',
      'data-consequence-hud': 'true',
    },
  });
  element.hidden = true;
  const textNode = createNode(doc, 'span', {
    className: 'consequence-hud-text',
    text: '',
  });
  element.appendChild(textNode);
  parent.appendChild(element);

  const stats = {
    reads: 0,
    renders: 0,
    writes: 0,
    skippedThrottled: 0,
    skippedClosed: 0,
    skippedUnchanged: 0,
    invalidTicks: 0,
    readFailures: 0,
    listeners: 0,
    xpWrites: 0,
    historyScans: 0,
    historyRebuilds: 0,
    xpLossMessages: 0,
    lastTick: null,
  };

  function resolveActive() {
    if (disposed) return false;
    if (isActiveGetter) return Boolean(isActiveGetter());
    return activeState !== false;
  }

  function invalidTick(tick) {
    stats.invalidTicks += 1;
    return cloneFreeze({
      code: CITY_CONSEQUENCE_HUD_CODES.INVALID_TICK,
      reads: 0,
      renders: 0,
      writes: 0,
      tick: validTick(tick) ? tick : null,
      hidden: element.hidden,
      historyRebuilds: 0,
      xpLossMessages: 0,
    });
  }

  function update(tickInput) {
    if (disposed) {
      return cloneFreeze({
        code: CITY_CONSEQUENCE_HUD_CODES.SKIPPED_CLOSED,
        reason: 'DISPOSED',
        reads: 0,
        renders: 0,
        writes: 0,
        hidden: true,
        historyRebuilds: 0,
        xpLossMessages: 0,
      });
    }
    const tick = tickInput === undefined && getTick ? getTick() : tickInput;
    if (!validTick(tick)) return invalidTick(tick);
    if (!resolveActive()) {
      stats.skippedClosed += 1;
      return cloneFreeze({
        code: CITY_CONSEQUENCE_HUD_CODES.SKIPPED_CLOSED,
        reason: 'INACTIVE',
        reads: 0,
        renders: 0,
        writes: 0,
        tick,
        hidden: element.hidden,
        historyRebuilds: 0,
        xpLossMessages: 0,
      });
    }
    if (lastTick !== null) {
      if (tick < lastTick) return invalidTick(tick);
      if (tick - lastTick < CITY_UI_REFRESH_TICKS) {
        stats.skippedThrottled += 1;
        return cloneFreeze({
          code: CITY_CONSEQUENCE_HUD_CODES.SKIPPED_THROTTLED,
          reads: 0,
          renders: 0,
          writes: 0,
          tick,
          hidden: element.hidden,
          historyRebuilds: 0,
          xpLossMessages: 0,
        });
      }
    }
    lastTick = tick;
    stats.lastTick = tick;
    stats.reads += 1;
    let result;
    try {
      result = readFn(tick);
    } catch (error) {
      stats.readFailures += 1;
      return cloneFreeze({
        code: CITY_CONSEQUENCE_HUD_CODES.READ_FAILED,
        reads: 1,
        renders: 0,
        writes: 0,
        tick,
        reason: typeof error?.reason === 'string' ? error.reason : null,
        message: typeof error?.message === 'string' ? error.message : String(error),
        hidden: element.hidden,
        historyRebuilds: 0,
        xpLossMessages: 0,
      });
    }
    if (!result || result.ok === false) {
      stats.readFailures += 1;
      return cloneFreeze({
        code: CITY_CONSEQUENCE_HUD_CODES.READ_FAILED,
        reads: 1,
        renders: 0,
        writes: 0,
        tick,
        reason: typeof result?.reason === 'string' ? result.reason : CITY_UNAVAILABLE_REASONS.READ_FAILED,
        message: typeof result?.message === 'string' ? result.message : 'Consequence read model unavailable',
        hidden: element.hidden,
        historyRebuilds: 0,
        xpLossMessages: 0,
      });
    }
    const plan = result.plan ?? null;
    if (!plan) {
      const wasChanged = !lastHidden;
      lastPlanSignature = '';
      if (wasChanged) {
        lastHidden = true;
        element.hidden = true;
        element.setAttribute('aria-hidden', 'true');
        textNode.textContent = '';
        stats.writes += 1;
        stats.renders += 1;
      } else {
        stats.skippedUnchanged += 1;
      }
      return cloneFreeze({
        code: wasChanged ? CITY_CONSEQUENCE_HUD_CODES.UPDATED : CITY_CONSEQUENCE_HUD_CODES.SKIPPED_UNCHANGED,
        reads: 1,
        renders: wasChanged ? 1 : 0,
        writes: wasChanged ? 1 : 0,
        tick,
        hidden: true,
        planState: null,
        historyRebuilds: 0,
        xpLossMessages: 0,
      });
    }
    const signature = `${plan.state}\n${plan.text}`;
    if (signature === lastPlanSignature && !lastHidden) {
      stats.skippedUnchanged += 1;
      return cloneFreeze({
        code: CITY_CONSEQUENCE_HUD_CODES.SKIPPED_UNCHANGED,
        reads: 1,
        renders: 0,
        writes: 0,
        tick,
        hidden: false,
        planState: plan.state,
        historyRebuilds: 0,
        xpLossMessages: 0,
      });
    }
    lastPlanSignature = signature;
    if (textNode.textContent !== plan.text) textNode.textContent = plan.text;
    if (lastHidden) {
      lastHidden = false;
      element.hidden = false;
      element.setAttribute('aria-hidden', 'false');
    }
    element.setAttribute('data-state', plan.state);
    element.setAttribute('data-current-day-matches-tick', String(plan.currentDayMatchesTick === true));
    element.setAttribute('data-mission-plan', plan.missionPlan?.state ?? CITY_MISSION_PLAN_STATES.NONE);
    element.setAttribute('data-xp-granted', String(plan.missionPlan?.xpGranted ?? 0));
    stats.writes += 1;
    stats.renders += 1;
    return cloneFreeze({
      code: CITY_CONSEQUENCE_HUD_CODES.UPDATED,
      reads: 1,
      renders: 1,
      writes: 1,
      tick,
      hidden: false,
      planState: plan.state,
      plan,
      historyRebuilds: 0,
      xpLossMessages: 0,
    });
  }

  function statsSnapshot() {
    return cloneFreeze({
      version: CITY_PANEL_VERSION,
      id,
      active: resolveActive(),
      disposed,
      lastTick,
      listeners: 0,
      historyScans: 0,
      historyRebuilds: 0,
      xpLossMessages: 0,
      xpWrites: 0,
      ...stats,
    });
  }

  function dispose() {
    if (disposed) return cloneFreeze({ ok: true, code: 'ALREADY_DISPOSED', id });
    disposed = true;
    if (element.parentNode && typeof element.parentNode.removeChild === 'function') {
      element.parentNode.removeChild(element);
    }
    return cloneFreeze({ ok: true, code: 'DISPOSED', id });
  }

  return Object.freeze({
    version: CITY_PANEL_VERSION,
    id,
    element,
    update,
    setActive(value) {
      activeState = Boolean(value);
      return activeState;
    },
    isActive: resolveActive,
    planText() {
      return lastHidden ? null : textNode.textContent;
    },
    stats: statsSnapshot,
    dispose,
  });
}
