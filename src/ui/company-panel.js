/**
 * Company panel (PBI 349): pure read-only projections, UI read/action service
 * and an accessible modal dialog over the real company finance ledger and
 * company evolution read models (PBI 326/327, ECONOMY.md §10.4).
 *
 * Responsibility: project revenue, net operating costs, profit (negative
 * explicitly marked), cash, fleet value and company level verbatim from the
 * domain read models; list chronological simulated months from the finance
 * window (NO_DATA/null/"no data" vs real `0 SDA`, negative profit preserved),
 * seven operating cost categories with exact last-month/window/share values,
 * the last costed ride lines and quantities, and every versioned vehicle
 * offer/cost upgrade with cost, effect/cap and state. Available investments
 * require explicit in-panel confirmation and travel only through the company
 * evolution port; refusals return and display the real closed code/detail and
 * leave the ledger/fleet unchanged.
 * Invariants: the panel/service own no ledger, store, clock, simulation tick
 * or renderer; they never read/write XP, profile, style, tariffs or the
 * commercial settlement ledger. Closed `refresh()`/`update()` return
 * SKIPPED_CLOSED with zero reads/renders; open refreshes are throttled by the
 * PBI 336 host to <=10 Hz (12 fixed ticks at 120 Hz); zero window/document
 * listeners are installed. Escape/focus trap/focus restore/pause belong to
 * the host surface.
 * Contract: constants/codes/labels/formatters, `normalizeCompanyMonthWindow`,
 * `buildCompanyProjection(input)`, `createCompanyUiService({ finance,
 * evolution, getTick?, defaultMonths? })`, `createCompanyPanel({ host,
 * service, triggerParent?, parent?, id?, windowMonths? })`.
 */
import {
  COMPANY_COST_CATEGORY_LIST,
  COMPANY_FIXED_CATEGORY_LIST,
} from '../sim/company-finance.js';

export const COMPANY_PANEL_VERSION = '349-company-panel-v1';
export const COMPANY_PANEL_ID = 'company';
/** The Company button is host-mounted; no dedicated global hotkey is claimed. */
export const COMPANY_PANEL_HOTKEY = null;
export const COMPANY_UI_TICK_HZ = 120;
export const COMPANY_UI_REFRESH_HZ = 10;
export const COMPANY_UI_REFRESH_TICKS = 12;
export const COMPANY_PANEL_DEFAULT_MONTH_WINDOW = 12;
export const COMPANY_PANEL_MAX_MONTH_WINDOW = 24;

export const COMPANY_UI_CODES = Object.freeze({
  REFRESHED: 'REFRESHED',
  SKIPPED_UNCHANGED: 'SKIPPED_UNCHANGED',
  SKIPPED_THROTTLED: 'SKIPPED_THROTTLED',
  SKIPPED_CLOSED: 'SKIPPED_CLOSED',
  INVALID_TICK: 'INVALID_TICK',
  READ_FAILED: 'READ_FAILED',
  READ_MODEL_UNAVAILABLE: 'READ_MODEL_UNAVAILABLE',
  PURCHASED: 'PURCHASED',
  UPGRADED: 'UPGRADED',
  REFUSED: 'REFUSED',
  INVALID_INPUT: 'INVALID_INPUT',
  DOMAIN_THREW: 'DOMAIN_THREW',
});

export const COMPANY_PANEL_LABELS = Object.freeze({
  TITLE: 'Company',
  DESCRIPTION: 'Read-only company finance and evolution projection: revenue, net operating costs, profit (negative explicitly marked), cash, fleet value and company level from the separate company ledger, plus simulated months, seven cost categories, the last costed ride and the versioned vehicle offer and cost-upgrade catalogs. Available investments require explicit confirmation and travel only through the real company evolution port; refusals show their closed code and detail.',
  TRIGGER: 'Company',
  INDICATORS: 'Company indicators',
  MONTHS: 'Simulated months',
  COSTS: 'Operating costs by category',
  LAST_RIDE: 'Last costed ride',
  INVESTMENTS: 'Investments — vehicle offers and cost upgrades',
  OFFERS: 'Vehicle offers (one-time)',
  UPGRADES: 'Cost-reduction upgrades',
  PENDING: 'Pending cost modifiers (next simulated month)',
});

export const COMPANY_SIDE_EFFECTS = Object.freeze({
  historyScans: 0,
  xpWrites: 0,
  profileWrites: 0,
  economyWrites: 0,
  tariffWrites: 0,
  styleWrites: 0,
  ledgerWrites: 0,
});

export const COMPANY_CATEGORY_FIELDS = Object.freeze({
  ENERGY: 'energyCostMinorUnits',
  MAINTENANCE: 'maintenanceCostMinorUnits',
  INCIDENT: 'incidentCostMinorUnits',
  SERVICE: 'serviceCostMinorUnits',
  INSURANCE: 'insuranceCostMinorUnits',
  SALARIES: 'salariesCostMinorUnits',
  LICENSES: 'licensesCostMinorUnits',
});

const FIXED_CATEGORY_SET = new Set(COMPANY_FIXED_CATEGORY_LIST);

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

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

function stringOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function safeIdPart(value) {
  return String(value ?? 'unknown').replace(/[^A-Za-z0-9_-]/g, '_');
}

export function normalizeCompanyMonthWindow(value, fallback = COMPANY_PANEL_DEFAULT_MONTH_WINDOW) {
  if (!Number.isSafeInteger(value)) return fallback;
  if (value < 1) return 1;
  if (value > COMPANY_PANEL_MAX_MONTH_WINDOW) return COMPANY_PANEL_MAX_MONTH_WINDOW;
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

export function formatAverageSdaMinorUnits(numeratorMinorUnits, denominatorCount) {
  if (typeof numeratorMinorUnits !== 'number' || !Number.isFinite(numeratorMinorUnits)
    || !Number.isSafeInteger(denominatorCount) || denominatorCount <= 0) {
    return 'no data';
  }
  const value = numeratorMinorUnits / denominatorCount;
  if (!Number.isFinite(value)) return 'n/a';
  const sign = value < 0 ? '-' : '';
  const major = Math.abs(value) / 100;
  return `${sign}${major.toFixed(2)} SDA (exact sum ${numeratorMinorUnits} / ${denominatorCount} months)`;
}

function formatCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : 'no data';
}

/* -------------------------------------------------------------------------- */
/* Pure projection                                                            */
/* -------------------------------------------------------------------------- */

function emptyCategoryMap() {
  const out = {};
  for (const category of COMPANY_COST_CATEGORY_LIST) out[category] = null;
  return out;
}

function projectMonth(entry) {
  const monthNumber = intOrNull(entry?.monthNumber ?? entry?.month);
  const monthIndex = intOrNull(entry?.monthIndex ?? entry?.periodIndex);
  const periodId = stringOrNull(entry?.periodId);
  const rowKey = periodId ?? `month-${monthIndex ?? '?'}`;
  const label = `Simulated month ${monthNumber ?? '?'}`;
  const available = Boolean(entry) && entry.state === 'AVAILABLE';
  const completeness = stringOrNull(entry?.completeness);
  const partial = completeness === 'PARTIAL' || entry?.partial === true;
  if (!available) {
    const categories = emptyCategoryMap();
    return {
      rowKey,
      periodId,
      monthIndex,
      monthNumber,
      label,
      state: 'NO_DATA',
      hasData: false,
      completeness,
      partial,
      revenueMinorUnits: null,
      netCostMinorUnits: null,
      grossCostMinorUnits: null,
      adjustmentMinorUnits: null,
      profitMinorUnits: null,
      profitIsNegative: false,
      profitMarker: null,
      terminalRides: null,
      completedRides: null,
      failedRides: null,
      cancelledRides: null,
      investmentsMinorUnits: null,
      investmentCount: null,
      categories,
      display: {
        revenue: 'no data',
        netCost: 'no data',
        grossCost: 'no data',
        adjustments: 'no data',
        profit: 'no data',
        terminalRides: 'no data',
        investments: 'no data',
      },
      profitLabel: 'no data',
      partialNote: partial ? 'PARTIAL — current simulated month observed so far.' : null,
      note: 'no data',
    };
  }
  const revenueMinorUnits = intOrNull(entry.revenueMinorUnits);
  const netCostMinorUnits = intOrNull(entry.netCostMinorUnits);
  const grossCostMinorUnits = intOrNull(entry.grossCostMinorUnits);
  const adjustmentMinorUnits = intOrNull(entry.adjustmentMinorUnits);
  const profitMinorUnits = intOrNull(entry.profitMinorUnits);
  const profitIsNegative = entry.profitIsNegative === true
    || (typeof profitMinorUnits === 'number' && profitMinorUnits < 0);
  const profitMarker = profitMinorUnits === null
    ? null
    : (profitIsNegative ? 'NEGATIVE' : profitMinorUnits === 0 ? 'ZERO' : 'POSITIVE');
  const categories = {};
  for (const category of COMPANY_COST_CATEGORY_LIST) {
    categories[category] = intOrNull(entry[COMPANY_CATEGORY_FIELDS[category]]);
  }
  const terminalRides = intOrNull(entry.terminalRides);
  return {
    rowKey,
    periodId,
    monthIndex,
    monthNumber,
    label,
    state: 'AVAILABLE',
    hasData: true,
    completeness,
    partial,
    revenueMinorUnits,
    netCostMinorUnits,
    grossCostMinorUnits,
    adjustmentMinorUnits,
    profitMinorUnits,
    profitIsNegative,
    profitMarker,
    terminalRides,
    completedRides: intOrNull(entry.completedRides),
    failedRides: intOrNull(entry.failedRides),
    cancelledRides: intOrNull(entry.cancelledRides),
    investmentsMinorUnits: intOrNull(entry.investmentsMinorUnits),
    investmentCount: intOrNull(entry.investmentCount),
    categories,
    display: {
      revenue: formatMinorUnitsSda(revenueMinorUnits),
      netCost: formatMinorUnitsSda(netCostMinorUnits),
      grossCost: formatMinorUnitsSda(grossCostMinorUnits),
      adjustments: formatMinorUnitsSda(adjustmentMinorUnits),
      profit: formatMinorUnitsSda(profitMinorUnits),
      terminalRides: formatCount(terminalRides),
      investments: formatMinorUnitsSda(intOrNull(entry.investmentsMinorUnits)),
    },
    profitLabel: profitMinorUnits === null
      ? 'no data'
      : (profitIsNegative
        ? `${formatMinorUnitsSda(profitMinorUnits)} (NEGATIVE)`
        : formatMinorUnitsSda(profitMinorUnits)),
    partialNote: partial ? 'PARTIAL — current simulated month observed so far; not comparable as a full month.' : null,
    note: completeness === 'PARTIAL' ? 'PARTIAL' : null,
  };
}

function projectLastCostedRide(lastModel) {
  if (!lastModel || !lastModel.entry || typeof lastModel.entry !== 'object') {
    const categories = {};
    for (const category of COMPANY_COST_CATEGORY_LIST) {
      categories[category] = {
        category,
        present: false,
        state: 'NO_DATA',
        lineId: null,
        costModelVersion: null,
        quantity: null,
        unit: null,
        rateMinorUnits: null,
        rateDisplay: 'no data',
        amountMinorUnits: null,
        amountDisplay: 'no data',
        display: 'no data',
      };
    }
    return {
      state: 'NO_DATA',
      reason: 'NO_COSTED_RIDES',
      message: 'no costed ride has been recorded',
      rideId: null,
      entryId: null,
      tick: null,
      monthPeriodId: null,
      terminalState: null,
      terminalReason: null,
      passengerAboard: null,
      revenueMinorUnits: null,
      revenueDisplay: 'no data',
      grossCostMinorUnits: null,
      grossCostDisplay: 'no data',
      adjustmentMinorUnits: null,
      adjustmentDisplay: 'no data',
      netCostMinorUnits: null,
      netCostDisplay: 'no data',
      profitMinorUnits: null,
      profitDisplay: 'no data',
      profitLabel: 'no data',
      profitIsNegative: false,
      adjustmentCount: 0,
      plannedDistanceM: null,
      incidentCount: null,
      costScheduleVersion: null,
      currency: null,
      categories,
    };
  }
  const entry = lastModel.entry;
  const lines = Array.isArray(entry.lines) ? entry.lines : [];
  const lineByCategory = new Map();
  for (const line of lines) {
    if (line && typeof line.category === 'string') lineByCategory.set(line.category, line);
  }
  const categories = {};
  for (const category of COMPANY_COST_CATEGORY_LIST) {
    const line = lineByCategory.get(category) ?? null;
    if (line) {
      const rate = intOrNull(line.rateMinorUnits);
      const amount = intOrNull(line.amountMinorUnits);
      const quantity = typeof line.quantity === 'number' && Number.isFinite(line.quantity)
        ? line.quantity
        : null;
      categories[category] = {
        category,
        present: true,
        state: 'AVAILABLE',
        lineId: stringOrNull(line.lineId),
        costModelVersion: stringOrNull(line.costModelVersion),
        quantity,
        unit: stringOrNull(line.unit),
        rateMinorUnits: rate,
        rateDisplay: formatMinorUnitsSda(rate),
        amountMinorUnits: amount,
        amountDisplay: formatMinorUnitsSda(amount),
        display: `${quantity === null ? 'n/a' : quantity} ${line.unit ?? ''} × ${formatMinorUnitsSda(rate)}/${line.unit ?? 'unit'} = ${formatMinorUnitsSda(amount)}`.trim(),
      };
    } else if (FIXED_CATEGORY_SET.has(category)) {
      categories[category] = {
        category,
        present: false,
        state: 'NOT_ON_RIDE',
        lineId: null,
        costModelVersion: null,
        quantity: null,
        unit: null,
        rateMinorUnits: null,
        rateDisplay: null,
        amountMinorUnits: null,
        amountDisplay: null,
        display: 'not on ride cost entry (monthly fixed category)',
      };
    } else {
      categories[category] = {
        category,
        present: false,
        state: 'MISSING',
        lineId: null,
        costModelVersion: null,
        quantity: null,
        unit: null,
        rateMinorUnits: null,
        rateDisplay: 'no data',
        amountMinorUnits: null,
        amountDisplay: 'no data',
        display: 'no data',
      };
    }
  }
  const revenueMinorUnits = intOrNull(lastModel.revenueMinorUnits);
  const grossCostMinorUnits = intOrNull(lastModel.grossCostMinorUnits);
  const adjustmentMinorUnits = intOrNull(lastModel.adjustmentMinorUnits);
  const netCostMinorUnits = intOrNull(lastModel.netCostMinorUnits);
  const profitMinorUnits = intOrNull(lastModel.profitMinorUnits);
  const profitIsNegative = lastModel.profitIsNegative === true
    || (typeof profitMinorUnits === 'number' && profitMinorUnits < 0);
  return {
    state: 'AVAILABLE',
    reason: null,
    message: null,
    rideId: stringOrNull(entry.rideId),
    entryId: stringOrNull(entry.entryId),
    tick: intOrNull(entry.tick),
    monthPeriodId: stringOrNull(entry.monthPeriodId),
    terminalState: stringOrNull(entry.terminalState),
    terminalReason: stringOrNull(entry.terminalReason),
    passengerAboard: entry.passengerAboard === true,
    revenueMinorUnits,
    revenueDisplay: formatMinorUnitsSda(revenueMinorUnits),
    grossCostMinorUnits,
    grossCostDisplay: formatMinorUnitsSda(grossCostMinorUnits),
    adjustmentMinorUnits,
    adjustmentDisplay: formatMinorUnitsSda(adjustmentMinorUnits),
    netCostMinorUnits,
    netCostDisplay: formatMinorUnitsSda(netCostMinorUnits),
    profitMinorUnits,
    profitDisplay: formatMinorUnitsSda(profitMinorUnits),
    profitLabel: profitMinorUnits === null
      ? 'no data'
      : (profitIsNegative
        ? `${formatMinorUnitsSda(profitMinorUnits)} (NEGATIVE)`
        : formatMinorUnitsSda(profitMinorUnits)),
    profitIsNegative,
    adjustmentCount: Array.isArray(lastModel.adjustments) ? lastModel.adjustments.length : 0,
    plannedDistanceM: typeof entry.plannedDistanceM === 'number' && Number.isFinite(entry.plannedDistanceM)
      ? entry.plannedDistanceM
      : null,
    incidentCount: intOrNull(entry.incidentCount),
    costScheduleVersion: stringOrNull(entry.costScheduleVersion),
    currency: stringOrNull(entry.currency),
    categories,
  };
}

function projectModifier(modifier) {
  return {
    modifierEntryId: stringOrNull(modifier?.modifierEntryId),
    upgradeId: stringOrNull(modifier?.upgradeId),
    category: stringOrNull(modifier?.category),
    modifierVersion: stringOrNull(modifier?.modifierVersion),
    declaredEffectBasisPoints: intOrNull(modifier?.declaredEffectBasisPoints),
    effectiveBasisPoints: intOrNull(modifier?.effectiveBasisPoints),
    effectCapBasisPoints: intOrNull(modifier?.effectCapBasisPoints),
    status: stringOrNull(modifier?.status),
    pending: modifier?.pending === true,
    active: modifier?.active === true,
    tick: intOrNull(modifier?.tick),
    effectiveFromTick: intOrNull(modifier?.effectiveFromTick),
    effectiveFromMonthPeriodId: stringOrNull(modifier?.effectiveFromMonthPeriodId),
    effectiveFromMonthIndex: intOrNull(modifier?.effectiveFromMonthIndex),
    investmentId: stringOrNull(modifier?.investmentId),
  };
}

function projectOfferRow(offer, context) {
  const owned = offer.owned === true;
  const levelMet = offer.levelMet === true;
  const affordable = offer.affordable === true;
  const costMinorUnits = intOrNull(offer.costMinorUnits);
  const costDisplay = formatMinorUnitsSda(costMinorUnits);
  const requiredLevel = intOrNull(offer.requiredLevel);
  const ownedPurchase = context.purchaseByOffer.get(offer.offerId) ?? null;
  let state;
  let disabledReason;
  let disabledDetail;
  if (owned) {
    state = 'OWNED';
    disabledReason = 'ALREADY_OWNED';
    disabledDetail = `${offer.offerId} is already owned (one-time offer)`;
  } else if (!levelMet) {
    state = 'LEVEL_REQUIRED';
    disabledReason = 'LEVEL_REQUIRED';
    disabledDetail = `requires company level ${requiredLevel ?? '?'}, current level ${context.currentLevel ?? '?'}`;
  } else if (!affordable) {
    state = 'INSUFFICIENT_CASH';
    disabledReason = 'INSUFFICIENT_CASH';
    disabledDetail = `cost ${costDisplay} exceeds available cash ${context.cashDisplay}`;
  } else {
    state = 'AVAILABLE';
    disabledReason = null;
    disabledDetail = null;
  }
  const actionEnabled = state === 'AVAILABLE';
  return {
    id: offer.offerId,
    kind: 'offer',
    offerId: offer.offerId,
    classId: stringOrNull(offer.classId),
    costMinorUnits,
    costDisplay,
    requiredLevel,
    owned,
    affordable,
    levelMet,
    levelTableVersion: stringOrNull(offer.levelTableVersion) ?? context.levelTableVersion,
    effectBasisPoints: null,
    declaredEffectBasisPoints: null,
    effectiveEffectBasisPoints: null,
    effectCapBasisPoints: null,
    effect: {
      kind: 'ADD_TAXI',
      classId: stringOrNull(offer.classId),
      display: `Adds one ${offer.classId} taxi to the fleet (one-time offer)`,
    },
    state,
    pending: false,
    modifierStatus: null,
    effectiveFromTick: null,
    effectiveFromMonthPeriodId: null,
    effectiveFromMonthIndex: null,
    modifierEntryId: null,
    disabled: !actionEnabled,
    actionEnabled,
    disabledReason,
    disabledDetail,
    disabledLabel: disabledReason ? `${disabledReason} — ${disabledDetail}` : null,
    ownedPurchase: ownedPurchase
      ? {
        vehicleId: stringOrNull(ownedPurchase.vehicleId),
        slot: intOrNull(ownedPurchase.slot),
        tick: intOrNull(ownedPurchase.tick),
        classId: stringOrNull(ownedPurchase.classId),
        costMinorUnits: intOrNull(ownedPurchase.costMinorUnits),
        companyLevelBefore: intOrNull(ownedPurchase.companyLevelBefore),
        companyLevelAfter: intOrNull(ownedPurchase.companyLevelAfter),
      }
      : null,
  };
}

function projectUpgradeRow(upgrade, context) {
  const owned = upgrade.owned === true;
  const levelMet = upgrade.levelMet === true;
  const affordable = upgrade.affordable === true;
  const costMinorUnits = intOrNull(upgrade.costMinorUnits);
  const costDisplay = formatMinorUnitsSda(costMinorUnits);
  const requiredLevel = intOrNull(upgrade.requiredLevel);
  const declaredEffectBasisPoints = intOrNull(upgrade.declaredEffectBasisPoints);
  const effectiveBasisPoints = intOrNull(upgrade.effectiveBasisPoints);
  const effectCapBasisPoints = intOrNull(upgrade.effectCapBasisPoints);
  const category = stringOrNull(upgrade.category);
  const modifier = context.modifierByUpgrade.get(upgrade.upgradeId) ?? null;
  const isPending = owned && modifier !== null && (modifier.pending === true || modifier.status === 'PENDING');
  const ownedRecord = context.upgradeRecordById.get(upgrade.upgradeId) ?? null;
  let state;
  let pending;
  let disabledReason;
  let disabledDetail;
  if (owned && isPending) {
    state = 'PENDING';
    pending = true;
    disabledReason = 'PENDING_NEXT_MONTH';
    disabledDetail = `owned; pending effect starts at the next simulated month (tick ${modifier.effectiveFromTick}, ${modifier.effectiveFromMonthPeriodId})`;
  } else if (owned) {
    state = 'OWNED';
    pending = false;
    disabledReason = 'ALREADY_OWNED';
    disabledDetail = `${upgrade.upgradeId} is already owned`;
  } else if (!levelMet) {
    state = 'LEVEL_REQUIRED';
    pending = false;
    disabledReason = 'LEVEL_REQUIRED';
    disabledDetail = `requires company level ${requiredLevel ?? '?'}, current level ${context.currentLevel ?? '?'}`;
  } else if (!affordable) {
    state = 'INSUFFICIENT_CASH';
    pending = false;
    disabledReason = 'INSUFFICIENT_CASH';
    disabledDetail = `cost ${costDisplay} exceeds available cash ${context.cashDisplay}`;
  } else {
    state = 'AVAILABLE';
    pending = false;
    disabledReason = null;
    disabledDetail = null;
  }
  const actionEnabled = state === 'AVAILABLE';
  const effectDisplay = `${category ?? 'unknown'}: declared ${declaredEffectBasisPoints ?? '?'} bp, actual effective ${effectiveBasisPoints ?? '?'} bp (cap ${effectCapBasisPoints ?? '?'} bp)`;
  return {
    id: upgrade.upgradeId,
    kind: 'upgrade',
    upgradeId: upgrade.upgradeId,
    category,
    modifierVersion: stringOrNull(upgrade.modifierVersion),
    costMinorUnits,
    costDisplay,
    requiredLevel,
    owned,
    affordable,
    levelMet,
    levelTableVersion: stringOrNull(upgrade.levelTableVersion) ?? context.levelTableVersion,
    declaredEffectBasisPoints,
    effectiveBasisPoints,
    effectCapBasisPoints,
    effect: {
      kind: 'COST_REDUCTION',
      category,
      declaredEffectBasisPoints,
      effectiveBasisPoints,
      effectCapBasisPoints,
      display: effectDisplay,
    },
    effectDisplay,
    state,
    pending,
    modifierStatus: modifier ? (stringOrNull(modifier.status) ?? (modifier.pending ? 'PENDING' : null)) : null,
    modifier,
    effectiveFromTick: modifier ? intOrNull(modifier.effectiveFromTick) : null,
    effectiveFromMonthPeriodId: modifier ? stringOrNull(modifier.effectiveFromMonthPeriodId) : null,
    effectiveFromMonthIndex: modifier ? intOrNull(modifier.effectiveFromMonthIndex) : null,
    modifierEntryId: modifier ? stringOrNull(modifier.modifierEntryId) : null,
    disabled: !actionEnabled,
    actionEnabled,
    disabledReason,
    disabledDetail,
    disabledLabel: disabledReason ? `${disabledReason} — ${disabledDetail}` : null,
    ownedUpgrade: ownedRecord
      ? {
        upgradeId: stringOrNull(ownedRecord.upgradeId),
        category: stringOrNull(ownedRecord.category),
        costMinorUnits: intOrNull(ownedRecord.costMinorUnits),
        tick: intOrNull(ownedRecord.tick),
        modifierEntryId: stringOrNull(ownedRecord.modifierEntryId),
        effectiveFromTick: intOrNull(ownedRecord.effectiveFromTick),
        effectiveFromMonthPeriodId: stringOrNull(ownedRecord.effectiveFromMonthPeriodId),
        companyLevelBefore: intOrNull(ownedRecord.companyLevelBefore),
        companyLevelAfter: intOrNull(ownedRecord.companyLevelAfter),
      }
      : null,
  };
}

function compactLastAction(action) {
  if (!action || typeof action !== 'object') return null;
  return {
    ok: action.ok === true,
    code: stringOrNull(action.code),
    status: stringOrNull(action.status),
    reason: stringOrNull(action.reason),
    detail: stringOrNull(action.detail),
    kind: stringOrNull(action.kind),
    domainAction: stringOrNull(action.domainAction),
    targetId: stringOrNull(action.targetId),
    tick: intOrNull(action.tick),
    unchanged: action.unchanged === true,
    offerId: stringOrNull(action.offerId),
    upgradeId: stringOrNull(action.upgradeId),
    vehicleId: stringOrNull(action.vehicleId),
    slot: intOrNull(action.slot),
    classId: stringOrNull(action.classId),
    pending: action.pending === true,
    effectiveFromTick: intOrNull(action.effectiveFromTick),
    effectiveFromMonthPeriodId: stringOrNull(action.effectiveFromMonthPeriodId),
    category: stringOrNull(action.category),
    declaredEffectBasisPoints: intOrNull(action.declaredEffectBasisPoints),
    effectiveBasisPoints: intOrNull(action.effectiveBasisPoints),
    effectCapBasisPoints: intOrNull(action.effectCapBasisPoints),
  };
}

export function buildCompanyProjection(input = {}) {
  if (!isPlainObject(input)) {
    return cloneFreeze({
      ok: false,
      version: COMPANY_PANEL_VERSION,
      kind: 'COMPANY_PANEL_PROJECTION',
      code: COMPANY_UI_CODES.READ_MODEL_UNAVAILABLE,
      reason: 'INVALID_INPUT',
      message: 'buildCompanyProjection requires an options object',
      historyScans: 0,
      xpWrites: 0,
      economyWrites: 0,
      profileWrites: 0,
      tariffWrites: 0,
      styleWrites: 0,
    });
  }
  const financeModel = input.financeModel;
  const evolutionModel = input.evolutionModel;
  if (!isPlainObject(financeModel) || !isPlainObject(evolutionModel)
    || !isPlainObject(financeModel.totals)) {
    return cloneFreeze({
      ok: false,
      version: COMPANY_PANEL_VERSION,
      kind: 'COMPANY_PANEL_PROJECTION',
      code: COMPANY_UI_CODES.READ_MODEL_UNAVAILABLE,
      reason: COMPANY_UI_CODES.READ_MODEL_UNAVAILABLE,
      message: 'company finance/evolution read models are unavailable',
      historyScans: 0,
      xpWrites: 0,
      economyWrites: 0,
      profileWrites: 0,
      tariffWrites: 0,
      styleWrites: 0,
    });
  }
  const windowMonths = normalizeCompanyMonthWindow(
    input.windowMonths ?? input.months ?? COMPANY_PANEL_DEFAULT_MONTH_WINDOW,
  );
  const tick = validTick(input.tick)
    ? input.tick
    : (intOrNull(financeModel.tick) ?? 0);
  const totals = financeModel.totals;
  const levels = isPlainObject(evolutionModel.companyLevel) ? evolutionModel.companyLevel : {};
  const financials = isPlainObject(evolutionModel.financials) ? evolutionModel.financials : {};
  const sourceMonths = Array.isArray(financeModel.months) ? financeModel.months : [];
  const months = sourceMonths.map(projectMonth);

  const usableNumbers = {
    revenue: 0,
    netCost: 0,
    profit: 0,
    categories: Object.fromEntries(COMPANY_COST_CATEGORY_LIST.map((category) => [category, 0])),
  };
  const present = { revenue: true, netCost: true, profit: true };
  const categoryPresent = Object.fromEntries(COMPANY_COST_CATEGORY_LIST.map((category) => [category, true]));
  let anyMissing = false;
  let availableMonthCount = 0;
  let noDataMonthCount = 0;
  for (const month of months) {
    if (month.state !== 'AVAILABLE') {
      noDataMonthCount += 1;
      continue;
    }
    availableMonthCount += 1;
    if (typeof month.revenueMinorUnits === 'number') usableNumbers.revenue += month.revenueMinorUnits;
    else { present.revenue = false; anyMissing = true; }
    if (typeof month.netCostMinorUnits === 'number') usableNumbers.netCost += month.netCostMinorUnits;
    else { present.netCost = false; anyMissing = true; }
    if (typeof month.profitMinorUnits === 'number') usableNumbers.profit += month.profitMinorUnits;
    else { present.profit = false; anyMissing = true; }
    for (const category of COMPANY_COST_CATEGORY_LIST) {
      const value = month.categories[category];
      if (typeof value === 'number') usableNumbers.categories[category] += value;
      else { categoryPresent[category] = false; anyMissing = true; }
    }
  }
  const hasAvailable = availableMonthCount > 0;
  const windowRevenue = hasAvailable && present.revenue ? usableNumbers.revenue : null;
  const windowNetCost = hasAvailable && present.netCost ? usableNumbers.netCost : null;
  const windowProfit = hasAvailable && present.profit ? usableNumbers.profit : null;
  const windowCategories = {};
  let windowGrossCategories = null;
  let categoriesComplete = true;
  for (const category of COMPANY_COST_CATEGORY_LIST) {
    const value = hasAvailable && categoryPresent[category] ? usableNumbers.categories[category] : null;
    windowCategories[category] = value;
    if (value === null) categoriesComplete = false;
  }
  if (hasAvailable && categoriesComplete) {
    windowGrossCategories = 0;
    for (const category of COMPANY_COST_CATEGORY_LIST) windowGrossCategories += windowCategories[category];
  }
  const averageMonthlyProfitMinorUnits = windowProfit !== null && availableMonthCount > 0
    ? windowProfit / availableMonthCount
    : null;

  const lastMonth = months.length > 0 ? months[months.length - 1] : null;
  const costRows = COMPANY_COST_CATEGORY_LIST.map((category) => {
    const lastMonthMinorUnits = lastMonth && lastMonth.state === 'AVAILABLE'
      ? lastMonth.categories[category]
      : null;
    const windowTotalMinorUnits = windowCategories[category];
    let share = null;
    if (typeof windowTotalMinorUnits === 'number'
      && typeof windowGrossCategories === 'number'
      && windowGrossCategories > 0) {
      const ratio = windowTotalMinorUnits / windowGrossCategories;
      share = {
        numeratorMinorUnits: windowTotalMinorUnits,
        denominatorMinorUnits: windowGrossCategories,
        ratio,
        percentText: `${(ratio * 100).toFixed(2)}%`,
        basisPoints: Math.round((windowTotalMinorUnits * 10_000) / windowGrossCategories),
      };
    }
    return {
      category,
      field: COMPANY_CATEGORY_FIELDS[category],
      lastMonthMinorUnits,
      lastMonthDisplay: formatMinorUnitsSda(lastMonthMinorUnits),
      lastMonthState: lastMonth ? lastMonth.state : 'NO_DATA',
      windowTotalMinorUnits,
      windowTotalDisplay: formatMinorUnitsSda(windowTotalMinorUnits),
      share,
      shareDisplay: share ? share.percentText : 'n/a',
    };
  });

  const revenueMinorUnits = intOrNull(totals.revenueMinorUnits);
  const netCostMinorUnits = intOrNull(totals.netCostMinorUnits);
  const profitMinorUnits = intOrNull(totals.profitMinorUnits);
  const profitIsNegative = totals.profitIsNegative === true
    || (typeof profitMinorUnits === 'number' && profitMinorUnits < 0);
  const cashMinorUnits = intOrNull(totals.cashMinorUnits);
  const rawFleetValue = isPlainObject(evolutionModel.fleetValue) ? evolutionModel.fleetValue : null;
  const fleetValueState = rawFleetValue && typeof rawFleetValue.state === 'string'
    ? rawFleetValue.state
    : 'UNAVAILABLE';
  const fleetValueReason = rawFleetValue && typeof rawFleetValue.reason === 'string'
    ? rawFleetValue.reason
    : 'FLEET_VALUE_UNAVAILABLE';
  const fleetValueMinorUnits = rawFleetValue ? intOrNull(rawFleetValue.valueMinorUnits) : null;
  const ownedAcquisition = rawFleetValue ? intOrNull(rawFleetValue.ownedAcquisitionValueMinorUnits) : null;
  const fleetDisplay = fleetValueState === 'AVAILABLE' && fleetValueMinorUnits !== null
    ? formatMinorUnitsSda(fleetValueMinorUnits)
    : `UNAVAILABLE [${fleetValueReason}]`;
  const fleetValue = {
    state: fleetValueState,
    reason: fleetValueState === 'AVAILABLE' ? null : fleetValueReason,
    valueMinorUnits: fleetValueState === 'AVAILABLE' ? fleetValueMinorUnits : null,
    valueDisplay: fleetValueState === 'AVAILABLE' ? formatMinorUnitsSda(fleetValueMinorUnits) : 'no data',
    display: fleetDisplay,
    initialFleetAcquisitionBasisMinorUnits: rawFleetValue
      ? intOrNull(rawFleetValue.initialFleetAcquisitionBasisMinorUnits)
      : null,
    ownedAcquisitionValueMinorUnits: ownedAcquisition,
    ownedAcquisitionValueDisplay: formatMinorUnitsSda(ownedAcquisition),
    purchasedVehicleCount: rawFleetValue ? intOrNull(rawFleetValue.purchasedVehicleCount) : null,
    depreciationModel: rawFleetValue ? stringOrNull(rawFleetValue.depreciationModel) : null,
    note: fleetValueState === 'AVAILABLE'
      ? 'Fleet value is the configured initial fleet basis plus the sum of owned vehicle acquisition values without depreciation.'
      : `Fleet value total is unavailable (${fleetValueReason}); owned purchase acquisition value is reported separately and no initial fleet basis is invented.`,
  };
  const levelValue = intOrNull(levels.level) ?? 1;
  const companyLevel = {
    level: levelValue,
    maxLevel: intOrNull(levels.maxLevel),
    levelTableVersion: stringOrNull(levels.levelTableVersion),
    reinvestedProfitMinorUnits: intOrNull(levels.reinvestedProfitMinorUnits),
    investmentMinorUnits: intOrNull(levels.investmentMinorUnits),
    profitHighWaterMinorUnits: intOrNull(levels.profitHighWaterMinorUnits),
    nextLevelThresholdMinorUnits: intOrNull(levels.nextLevelThresholdMinorUnits),
    finalLevel: levels.finalLevel === true,
    display: `Level ${levelValue}${levels.maxLevel ? ` / ${levels.maxLevel}` : ''}`,
  };

  const offerCatalogVersion = stringOrNull(input.offerCatalogVersion)
    ?? stringOrNull(evolutionModel.offerCatalogVersion)
    ?? null;
  const upgradeCatalogVersion = stringOrNull(input.upgradeCatalogVersion)
    ?? stringOrNull(evolutionModel.upgradeCatalogVersion)
    ?? null;
  const modifiers = Array.isArray(evolutionModel.modifiers) ? evolutionModel.modifiers : [];
  const modifierByUpgrade = new Map();
  for (const modifier of modifiers) {
    if (modifier && typeof modifier.upgradeId === 'string') {
      modifierByUpgrade.set(modifier.upgradeId, modifier);
    }
  }
  const purchases = Array.isArray(evolutionModel.purchases) ? evolutionModel.purchases : [];
  const purchaseByOffer = new Map();
  for (const purchase of purchases) {
    if (purchase && typeof purchase.offerId === 'string') purchaseByOffer.set(purchase.offerId, purchase);
  }
  const upgradeRecords = Array.isArray(evolutionModel.upgradeRecords) ? evolutionModel.upgradeRecords : [];
  const upgradeRecordById = new Map();
  for (const record of upgradeRecords) {
    if (record && typeof record.upgradeId === 'string') upgradeRecordById.set(record.upgradeId, record);
  }
  const cashForInvestments = cashMinorUnits ?? intOrNull(financials.cashMinorUnits);
  const cashDisplay = formatMinorUnitsSda(cashForInvestments);
  const context = {
    currentLevel: levelValue,
    levelTableVersion: companyLevel.levelTableVersion,
    cashDisplay,
    purchaseByOffer,
    modifierByUpgrade,
    upgradeRecordById,
  };
  const offers = (Array.isArray(evolutionModel.offers) ? evolutionModel.offers : [])
    .map((offer) => projectOfferRow(offer, context));
  const upgrades = (Array.isArray(evolutionModel.upgrades) ? evolutionModel.upgrades : [])
    .map((upgrade) => projectUpgradeRow(upgrade, context));
  const pendingModifiers = (Array.isArray(evolutionModel.pendingCostModifiers)
    ? evolutionModel.pendingCostModifiers
    : modifiers.filter((entry) => entry && (entry.pending === true || entry.status === 'PENDING')))
    .map(projectModifier);
  const activeModifiers = (Array.isArray(evolutionModel.activeCostModifiers)
    ? evolutionModel.activeCostModifiers
    : modifiers.filter((entry) => entry && (entry.active === true || entry.status === 'ACTIVE')))
    .map(projectModifier);

  const lastCostedRide = projectLastCostedRide(input.lastCostedRideModel ?? null);
  const lastAction = compactLastAction(input.lastAction);

  const chartPoints = months.map((month) => ({
    id: month.rowKey,
    rowKey: month.rowKey,
    label: month.label,
    state: month.state,
    value: month.profitMinorUnits,
    display: month.profitIsNegative ? month.profitLabel : month.display.profit,
    profitLabel: month.profitLabel,
    profitIsNegative: month.profitIsNegative,
    partial: month.partial,
    note: month.state === 'NO_DATA' ? 'no data' : (month.partial ? 'PARTIAL' : null),
    tooltip: `${month.label} — ${month.state === 'NO_DATA' ? 'no data' : month.profitLabel}`,
  }));
  const monthTableRows = months.map((month) => ({
    rowKey: month.rowKey,
    label: month.label,
    state: month.state,
    revenue: month.display.revenue,
    netCost: month.display.netCost,
    profit: month.profitLabel,
    terminalRides: month.display.terminalRides,
    profitIsNegative: month.profitIsNegative,
  }));
  const windowSummary = {
    windowMonths,
    availableMonthCount,
    noDataMonthCount,
    revenueMinorUnits: windowRevenue,
    revenueDisplay: formatMinorUnitsSda(windowRevenue),
    netCostMinorUnits: windowNetCost,
    netCostDisplay: formatMinorUnitsSda(windowNetCost),
    profitMinorUnits: windowProfit,
    profitDisplay: formatMinorUnitsSda(windowProfit),
    profitLabel: windowProfit === null
      ? 'no data'
      : (windowProfit < 0 ? `${formatMinorUnitsSda(windowProfit)} (NEGATIVE)` : formatMinorUnitsSda(windowProfit)),
    profitIsNegative: typeof windowProfit === 'number' && windowProfit < 0,
    categories: windowCategories,
    grossCategoryMinorUnits: windowGrossCategories,
    grossCategoryDisplay: formatMinorUnitsSda(windowGrossCategories),
    averageMonthlyProfitMinorUnits,
    averageMonthlyProfitDisplay: formatAverageSdaMinorUnits(windowProfit, availableMonthCount),
    averageExactFromSums: true,
    note: hasAvailable
      ? 'Sums include only AVAILABLE simulated months; NO_DATA months are excluded, never treated as zero. Averages are exact sums divided by the AVAILABLE month count.'
      : 'no available simulated months; totals and averages are no data, never invented zeros.',
  };

  return cloneFreeze({
    ok: true,
    version: COMPANY_PANEL_VERSION,
    kind: 'COMPANY_PANEL_PROJECTION',
    tick,
    financeTick: intOrNull(financeModel.tick),
    evolutionTick: intOrNull(evolutionModel.tick),
    currency: stringOrNull(financeModel.currency) ?? 'SDA',
    currencyMinorUnitsPerMajor: intOrNull(financeModel.currencyMinorUnitsPerMajor) ?? 100,
    catalogs: {
      offerCatalogVersion,
      upgradeCatalogVersion,
      levelTableVersion: companyLevel.levelTableVersion,
    },
    windowMonths,
    indicators: {
      revenue: {
        minorUnits: revenueMinorUnits,
        display: formatMinorUnitsSda(revenueMinorUnits),
        source: 'company_finance_totals.revenueMinorUnits',
      },
      netOperatingCosts: {
        minorUnits: netCostMinorUnits,
        display: formatMinorUnitsSda(netCostMinorUnits),
        source: 'company_finance_totals.netCostMinorUnits',
      },
      profit: {
        minorUnits: profitMinorUnits,
        display: formatMinorUnitsSda(profitMinorUnits),
        label: profitMinorUnits === null
          ? 'no data'
          : (profitIsNegative
            ? `${formatMinorUnitsSda(profitMinorUnits)} (NEGATIVE)`
            : formatMinorUnitsSda(profitMinorUnits)),
        isNegative: profitIsNegative,
        sign: profitMinorUnits === null ? null : (profitIsNegative ? 'NEGATIVE' : profitMinorUnits === 0 ? 'ZERO' : 'POSITIVE'),
        source: 'company_finance_totals.profitMinorUnits',
      },
      cash: {
        minorUnits: cashMinorUnits,
        display: formatMinorUnitsSda(cashMinorUnits),
        uncoveredLossMinorUnits: intOrNull(totals.uncoveredLossMinorUnits),
        uncoveredLossDisplay: formatMinorUnitsSda(intOrNull(totals.uncoveredLossMinorUnits)),
        source: 'company_finance_totals.cashMinorUnits',
      },
      fleetValue,
      companyLevel,
      historyScans: 0,
      xpWrites: 0,
      profileWrites: 0,
      economyWrites: 0,
      tariffWrites: 0,
      styleWrites: 0,
    },
    months,
    monthWindow: {
      window: windowMonths,
      maxWindow: COMPANY_PANEL_MAX_MONTH_WINDOW,
      presentCount: intOrNull(financeModel.monthWindow?.presentCount) ?? availableMonthCount,
      noDataCount: intOrNull(financeModel.monthWindow?.noDataCount) ?? noDataMonthCount,
      totalElapsedPeriods: intOrNull(financeModel.monthWindow?.totalElapsedPeriods),
      startIndex: intOrNull(financeModel.monthWindow?.startIndex),
      endIndex: intOrNull(financeModel.monthWindow?.endIndex),
    },
    chart: {
      id: 'monthly-profit',
      kind: 'MONTHLY_PROFIT',
      title: 'Monthly profit',
      period: 'simulated month',
      unit: 'SDA',
      windowMonths,
      observationCount: months.length,
      points: chartPoints,
    },
    tables: {
      months: {
        kind: 'COMPANY_MONTHS',
        caption: 'Company simulated months — same ordered month list as the monthly profit chart (NO_DATA vs real zero vs negative profit).',
        columns: [
          { key: 'label', label: 'Simulated month' },
          { key: 'state', label: 'State' },
          { key: 'revenue', label: 'Revenue' },
          { key: 'netCost', label: 'Net operating costs' },
          { key: 'profit', label: 'Profit' },
          { key: 'terminalRides', label: 'Terminal rides' },
        ],
        rows: monthTableRows,
      },
    },
    windowSummary,
    costs: {
      categories: costRows,
      windowAdjustmentMinorUnits: hasAvailable && present.netCost
        ? (() => {
          let sum = 0;
          let ok = true;
          for (const month of months) {
            if (month.state !== 'AVAILABLE') continue;
            if (typeof month.adjustmentMinorUnits !== 'number') { ok = false; break; }
            sum += month.adjustmentMinorUnits;
          }
          return ok ? sum : null;
        })()
        : null,
      windowNetCostMinorUnits: windowNetCost,
      windowNetCostDisplay: formatMinorUnitsSda(windowNetCost),
      windowGrossCategoryMinorUnits: windowGrossCategories,
      windowGrossCategoryDisplay: formatMinorUnitsSda(windowGrossCategories),
      lastMonthPeriodId: lastMonth ? lastMonth.periodId : null,
      lastMonthLabel: lastMonth ? lastMonth.label : null,
      lastMonthState: lastMonth ? lastMonth.state : 'NO_DATA',
      note: 'Operating cost categories are gross costs; signed adjustments are separate from categories and net operating cost = gross cost + adjustments. Shares use exact window category totals. Investments are separate cash outflows and never operating cost categories.',
    },
    lastCostedRide,
    investments: {
      offerCatalogVersion,
      upgradeCatalogVersion,
      levelTableVersion: companyLevel.levelTableVersion,
      currentLevel: levelValue,
      cashMinorUnits: cashForInvestments,
      cashDisplay,
      offers,
      upgrades,
      offersCount: offers.length,
      upgradesCount: upgrades.length,
      pendingModifiers,
      activeModifiers,
      note: 'Only offers and upgrades from the versioned evolution catalogs are listed. States come from the real evolution read model; available actions require explicit in-panel confirmation and are sent only through the evolution port. Historical cost entries and months are never rewritten; upgrade effects start at the next simulated month.',
    },
    lastAction,
    domainSideEffects: {
      finance: isPlainObject(financeModel.sideEffects) ? cloneFreeze(financeModel.sideEffects) : null,
      evolution: isPlainObject(evolutionModel.sideEffects) ? cloneFreeze(evolutionModel.sideEffects) : null,
    },
    ...COMPANY_SIDE_EFFECTS,
  });
}

/* -------------------------------------------------------------------------- */
/* UI read/action service                                                     */
/* -------------------------------------------------------------------------- */

function freezeOutcome(value) {
  return cloneFreeze(value);
}

function failureOutcome(kind, code, error) {
  const reason = typeof error?.reason === 'string' && error.reason ? error.reason : null;
  const detail = typeof error?.message === 'string' && error.message ? error.message : String(error);
  const closedCode = reason ?? (typeof error?.code === 'string' && error.code ? error.code : COMPANY_UI_CODES.DOMAIN_THREW);
  return freezeOutcome({
    ok: false,
    code: closedCode,
    status: 'ERROR',
    reason,
    detail,
    message: detail,
    kind,
    domainAction: kind === 'offer' ? 'VEHICLE_PURCHASE' : 'COST_UPGRADE',
    targetId: null,
    tick: null,
    unchanged: true,
    ...COMPANY_SIDE_EFFECTS,
  });
}

/**
 * Read/action service over real company finance + evolution instances. `read`
 * only calls finance/evolution read methods; `purchaseOffer`/`purchaseUpgrade`
 * only call the real evolution port with the host-supplied tick. No ledger,
 * store, clock, XP/profile/tariff/style writer or event listener is owned.
 */
export function createCompanyUiService(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('createCompanyUiService requires an options object');
  }
  const { finance, evolution } = options;
  if (!finance || typeof finance.readModel !== 'function' || typeof finance.entries !== 'function'
    || typeof finance.entryReadModel !== 'function') {
    throw new TypeError('createCompanyUiService requires a company finance ledger with readModel()/entries()/entryReadModel()');
  }
  if (!evolution || typeof evolution.readModel !== 'function'
    || typeof evolution.purchaseOffer !== 'function'
    || typeof evolution.purchaseUpgrade !== 'function') {
    throw new TypeError('createCompanyUiService requires company evolution with readModel()/purchaseOffer()/purchaseUpgrade()');
  }
  const getTick = typeof options.getTick === 'function' ? options.getTick : () => 0;
  const defaultMonths = normalizeCompanyMonthWindow(
    options.defaultMonths ?? COMPANY_PANEL_DEFAULT_MONTH_WINDOW,
  );
  const counters = {
    reads: 0,
    intents: 0,
    refusals: 0,
    errors: 0,
  };
  let lastOutcome = null;

  function resolveTick(inputTick) {
    if (validTick(inputTick)) return inputTick;
    let value;
    try {
      value = getTick();
    } catch {
      value = 0;
    }
    return validTick(value) ? value : 0;
  }

  function read(readOptions = {}) {
    const opts = isPlainObject(readOptions) ? readOptions : {};
    const tick = resolveTick(opts.tick ?? opts.reportTick);
    const months = normalizeCompanyMonthWindow(opts.months ?? opts.windowMonths ?? defaultMonths);
    counters.reads += 1;
    try {
      const financeModel = finance.readModel({ months, tick });
      const evolutionModel = evolution.readModel();
      const allEntries = finance.entries();
      const lastEntry = Array.isArray(allEntries) && allEntries.length > 0
        ? allEntries[allEntries.length - 1]
        : null;
      const lastCostedRideModel = lastEntry && typeof lastEntry.rideId === 'string'
        ? finance.entryReadModel(lastEntry.rideId)
        : null;
      const projection = buildCompanyProjection({
        financeModel,
        evolutionModel,
        lastCostedRideModel,
        windowMonths: months,
        tick,
        offerCatalogVersion: evolution.offerCatalog?.catalogVersion ?? null,
        upgradeCatalogVersion: evolution.upgradeCatalog?.catalogVersion ?? null,
        lastAction: lastOutcome,
      });
      return projection;
    } catch (error) {
      counters.errors += 1;
      const reason = typeof error?.reason === 'string' ? error.reason : null;
      const message = typeof error?.message === 'string' ? error.message : String(error);
      return freezeOutcome({
        ok: false,
        version: COMPANY_PANEL_VERSION,
        kind: 'COMPANY_PANEL_PROJECTION',
        code: COMPANY_UI_CODES.READ_FAILED,
        reason,
        message,
        tick,
        windowMonths: months,
        ...COMPANY_SIDE_EFFECTS,
      });
    }
  }

  function recordAction(kind, outcome) {
    counters.intents += 1;
    if (!outcome.ok) counters.refusals += 1;
    if (outcome.status === 'ERROR') counters.errors += 1;
    lastOutcome = outcome;
    return outcome;
  }

  function normalizeRefusal(kind, raw) {
    const reason = stringOrNull(raw?.reason) ?? stringOrNull(raw?.code) ?? COMPANY_UI_CODES.REFUSED;
    const detail = stringOrNull(raw?.detail);
    return freezeOutcome({
      ok: false,
      code: reason,
      status: stringOrNull(raw?.status) ?? COMPANY_UI_CODES.REFUSED,
      reason: stringOrNull(raw?.reason) ?? reason,
      detail,
      message: detail,
      kind,
      domainAction: stringOrNull(raw?.action) ?? (kind === 'offer' ? 'VEHICLE_PURCHASE' : 'COST_UPGRADE'),
      targetId: stringOrNull(raw?.targetId),
      tick: intOrNull(raw?.tick),
      unchanged: raw?.unchanged !== false,
      ...COMPANY_SIDE_EFFECTS,
    });
  }

  function purchaseOffer(payload) {
    const offerId = typeof payload === 'string'
      ? payload
      : (isPlainObject(payload) ? payload.offerId : undefined);
    const tick = resolveTick();
    let raw;
    try {
      raw = evolution.purchaseOffer({ offerId, tick });
    } catch (error) {
      return recordAction('offer', failureOutcome('offer', COMPANY_UI_CODES.DOMAIN_THREW, error));
    }
    if (!raw || raw.ok !== true) {
      return recordAction('offer', normalizeRefusal('offer', raw));
    }
    const purchase = raw.purchase && typeof raw.purchase === 'object' ? raw.purchase : null;
    const resolvedOfferId = stringOrNull(raw.offer?.offerId) ?? stringOrNull(purchase?.offerId)
      ?? stringOrNull(raw.targetId) ?? stringOrNull(offerId);
    const costMinorUnits = intOrNull(purchase?.costMinorUnits ?? raw.offer?.costMinorUnits);
    const detail = `Purchased ${resolvedOfferId ?? 'unknown'} (${raw.classId}) for ${formatMinorUnitsSda(costMinorUnits)} — vehicle ${raw.vehicleId} slot ${raw.slot}; company level ${raw.companyLevelBefore} -> ${raw.companyLevelAfter}.`;
    return recordAction('offer', freezeOutcome({
      ok: true,
      code: stringOrNull(raw.status) ?? COMPANY_UI_CODES.PURCHASED,
      status: stringOrNull(raw.status) ?? COMPANY_UI_CODES.PURCHASED,
      reason: null,
      detail,
      message: detail,
      kind: 'offer',
      domainAction: stringOrNull(raw.action) ?? 'VEHICLE_PURCHASE',
      targetId: resolvedOfferId,
      tick: intOrNull(raw.tick) ?? tick,
      unchanged: false,
      offerId: resolvedOfferId,
      classId: stringOrNull(raw.classId) ?? stringOrNull(purchase?.classId),
      vehicleId: stringOrNull(raw.vehicleId),
      slot: intOrNull(raw.slot),
      purchase,
      companyLevelBefore: intOrNull(raw.companyLevelBefore),
      companyLevelAfter: intOrNull(raw.companyLevelAfter),
      ...COMPANY_SIDE_EFFECTS,
    }));
  }

  function purchaseUpgrade(payload) {
    const upgradeId = typeof payload === 'string'
      ? payload
      : (isPlainObject(payload) ? payload.upgradeId : undefined);
    const tick = resolveTick();
    let raw;
    try {
      raw = evolution.purchaseUpgrade({ upgradeId, tick });
    } catch (error) {
      return recordAction('upgrade', failureOutcome('upgrade', COMPANY_UI_CODES.DOMAIN_THREW, error));
    }
    if (!raw || raw.ok !== true) {
      return recordAction('upgrade', normalizeRefusal('upgrade', raw));
    }
    const modifier = raw.modifierEntry && typeof raw.modifierEntry === 'object' ? raw.modifierEntry : null;
    const upgrade = raw.upgrade && typeof raw.upgrade === 'object' ? raw.upgrade : null;
    const upgradeRecord = raw.upgradeRecord && typeof raw.upgradeRecord === 'object' ? raw.upgradeRecord : null;
    const resolvedUpgradeId = stringOrNull(upgrade?.upgradeId) ?? stringOrNull(upgradeRecord?.upgradeId)
      ?? stringOrNull(modifier?.upgradeId) ?? stringOrNull(raw.targetId) ?? stringOrNull(upgradeId);
    const category = stringOrNull(upgrade?.category) ?? stringOrNull(modifier?.category)
      ?? stringOrNull(upgradeRecord?.category);
    const declaredEffectBasisPoints = intOrNull(modifier?.declaredEffectBasisPoints)
      ?? intOrNull(upgrade?.declaredEffectBasisPoints);
    const effectiveBasisPoints = intOrNull(modifier?.effectiveBasisPoints)
      ?? intOrNull(upgrade?.effectiveBasisPoints);
    const effectCapBasisPoints = intOrNull(modifier?.effectCapBasisPoints)
      ?? intOrNull(upgrade?.effectCapBasisPoints);
    const effectiveFromTick = intOrNull(raw.effectiveFromTick) ?? intOrNull(modifier?.effectiveFromTick);
    const effectiveFromMonthPeriodId = stringOrNull(raw.effectiveFromMonthPeriodId)
      ?? stringOrNull(modifier?.effectiveFromMonthPeriodId);
    const detail = `Upgraded ${resolvedUpgradeId ?? 'unknown'} on ${category ?? 'unknown category'} — declared ${declaredEffectBasisPoints ?? '?'} bp, effective ${effectiveBasisPoints ?? '?'} bp (cap ${effectCapBasisPoints ?? '?'} bp); owned, pending until simulated month ${effectiveFromMonthPeriodId ?? '?'} (tick ${effectiveFromTick ?? '?'}).`;
    return recordAction('upgrade', freezeOutcome({
      ok: true,
      code: stringOrNull(raw.status) ?? COMPANY_UI_CODES.UPGRADED,
      status: stringOrNull(raw.status) ?? COMPANY_UI_CODES.UPGRADED,
      reason: null,
      detail,
      message: detail,
      kind: 'upgrade',
      domainAction: stringOrNull(raw.action) ?? 'COST_UPGRADE',
      targetId: resolvedUpgradeId,
      tick: intOrNull(raw.tick) ?? tick,
      unchanged: false,
      upgradeId: resolvedUpgradeId,
      category,
      pending: raw.pending === true,
      effectiveFromTick,
      effectiveFromMonthPeriodId,
      declaredEffectBasisPoints,
      effectiveBasisPoints,
      effectCapBasisPoints,
      modifierEntry: modifier,
      upgradeRecord,
      companyLevelBefore: intOrNull(raw.companyLevelBefore),
      companyLevelAfter: intOrNull(raw.companyLevelAfter),
      ...COMPANY_SIDE_EFFECTS,
    }));
  }

  function stats() {
    return freezeOutcome({
      version: COMPANY_PANEL_VERSION,
      reads: counters.reads,
      intents: counters.intents,
      refusals: counters.refusals,
      errors: counters.errors,
      lastOutcome: lastOutcome ? compactLastAction(lastOutcome) : null,
      ...COMPANY_SIDE_EFFECTS,
      globalListeners: 0,
    });
  }

  return Object.freeze({
    version: COMPANY_PANEL_VERSION,
    read,
    purchaseOffer,
    purchaseUpgrade,
    stats,
    get lastAction() {
      return lastOutcome;
    },
    ...COMPANY_SIDE_EFFECTS,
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

function appendAll(parent, ...children) {
  for (const child of children) if (child) parent.appendChild(child);
  return parent;
}

function renderFailure(projection, ui, state) {
  const doc = ui.doc;
  ui.clear();
  state.controls.clear();
  const reason = projection?.reason ?? projection?.code ?? COMPANY_UI_CODES.READ_FAILED;
  ui.setStatus(`${projection?.code ?? COMPANY_UI_CODES.READ_FAILED}${projection?.reason ? ` — ${projection.reason}` : ''}${projection?.message ? `: ${projection.message}` : ''}`);
  const section = createNode(doc, 'section', {
    id: 'company-unavailable',
    className: 'company-section company-empty',
    attrs: { 'data-company-section': 'unavailable', 'data-reason': reason },
  });
  section.appendChild(createNode(doc, 'p', {
    className: 'company-line',
    text: `Company read model unavailable (${reason}). No values, offers or ledger history are invented and no global state is written.`,
  }));
  ui.add(section);
}

function renderIndicators(doc, section, projection) {
  const indicators = projection.indicators;
  {
    const summary = createNode(doc, 'div', {
      id: 'company-summary',
      className: 'company-summary',
      attrs: {
        'data-tick': String(projection.tick),
        'data-window-months': String(projection.windowMonths),
        'data-history-scans': String(projection.historyScans),
        'data-xp-writes': String(projection.xpWrites),
        'data-economy-writes': String(projection.economyWrites),
        'data-profile-writes': String(projection.profileWrites),
        'data-tariff-writes': String(projection.tariffWrites),
        'data-style-writes': String(projection.styleWrites),
        'data-profit-negative': String(indicators.profit.isNegative),
        'data-profit-sign': indicators.profit.sign ?? '',
        'data-profit-minor': indicators.profit.minorUnits === null ? '' : String(indicators.profit.minorUnits),
        'data-cash-minor': indicators.cash.minorUnits === null ? '' : String(indicators.cash.minorUnits),
        'data-company-level': String(indicators.companyLevel.level),
        'data-level-table-version': indicators.companyLevel.levelTableVersion ?? '',
        'data-fleet-value-state': indicators.fleetValue.state,
        'data-fleet-value-reason': indicators.fleetValue.reason ?? '',
        'data-offer-catalog-version': projection.catalogs.offerCatalogVersion ?? '',
        'data-upgrade-catalog-version': projection.catalogs.upgradeCatalogVersion ?? '',
      },
    });
    const revenue = createNode(doc, 'p', {
      id: 'company-indicator-revenue',
      className: 'company-metric',
      attrs: { 'data-metric': 'revenue', 'data-minor': indicators.revenue.minorUnits === null ? '' : String(indicators.revenue.minorUnits) },
      text: `Revenue: ${indicators.revenue.display}`,
    });
    const netCosts = createNode(doc, 'p', {
      id: 'company-indicator-net-costs',
      className: 'company-metric',
      attrs: { 'data-metric': 'netOperatingCosts', 'data-minor': indicators.netOperatingCosts.minorUnits === null ? '' : String(indicators.netOperatingCosts.minorUnits) },
      text: `Net operating costs: ${indicators.netOperatingCosts.display}`,
    });
    const profit = createNode(doc, 'p', {
      id: 'company-indicator-profit',
      className: 'company-metric',
      attrs: {
        'data-metric': 'profit',
        'data-minor': indicators.profit.minorUnits === null ? '' : String(indicators.profit.minorUnits),
        'data-negative': String(indicators.profit.isNegative),
        'data-sign': indicators.profit.sign ?? '',
      },
      text: `Profit: ${indicators.profit.label}${indicators.profit.isNegative ? ' — negative profit explicitly marked; never hidden or clamped' : ''}`,
    });
    const cash = createNode(doc, 'p', {
      id: 'company-indicator-cash',
      className: 'company-metric',
      attrs: { 'data-metric': 'cash', 'data-minor': indicators.cash.minorUnits === null ? '' : String(indicators.cash.minorUnits) },
      text: `Cash: ${indicators.cash.display}${indicators.cash.uncoveredLossMinorUnits > 0 ? ` · uncovered loss ${indicators.cash.uncoveredLossDisplay}` : ''}`,
    });
    const fleet = indicators.fleetValue;
    const fleetText = fleet.state === 'AVAILABLE'
      ? `Fleet value: ${fleet.display} — initial fleet basis ${formatMinorUnitsSda(fleet.initialFleetAcquisitionBasisMinorUnits)}, owned purchases ${fleet.ownedAcquisitionValueDisplay} across ${fleet.purchasedVehicleCount ?? '?'} vehicles (depreciation ${fleet.depreciationModel ?? 'NONE'})`
      : `Fleet value: ${fleet.display} — owned purchases ${fleet.ownedAcquisitionValueDisplay} across ${fleet.purchasedVehicleCount ?? 0} vehicles; initial fleet acquisition basis is open and no total is invented`;
    const fleetNode = createNode(doc, 'p', {
      id: 'company-indicator-fleet-value',
      className: 'company-metric',
      attrs: {
        'data-metric': 'fleetValue',
        'data-state': fleet.state,
        'data-reason': fleet.reason ?? '',
        'data-value-minor': fleet.valueMinorUnits === null ? '' : String(fleet.valueMinorUnits),
        'data-owned-acquisition-minor': fleet.ownedAcquisitionValueMinorUnits === null ? '' : String(fleet.ownedAcquisitionValueMinorUnits),
      },
      text: fleetText,
    });
    const level = indicators.companyLevel;
    const levelText = `Company level: ${level.level}${level.maxLevel ? ` / ${level.maxLevel}` : ''} (${level.levelTableVersion ?? 'unknown table'}) — reinvested ${formatMinorUnitsSda(level.reinvestedProfitMinorUnits)}, investments ${formatMinorUnitsSda(level.investmentMinorUnits)}, profit high-water ${formatMinorUnitsSda(level.profitHighWaterMinorUnits)}${level.nextLevelThresholdMinorUnits !== null ? `; next threshold ${formatMinorUnitsSda(level.nextLevelThresholdMinorUnits)}` : '; final level'}`;
    const levelNode = createNode(doc, 'p', {
      id: 'company-indicator-level',
      className: 'company-metric',
      attrs: {
        'data-metric': 'companyLevel',
        'data-level': String(level.level),
        'data-max-level': level.maxLevel === null ? '' : String(level.maxLevel),
        'data-level-table-version': level.levelTableVersion ?? '',
      },
      text: levelText,
    });
    const separation = createNode(doc, 'p', {
      id: 'company-indicator-separation',
      className: 'company-hint',
      text: `Separation: historyScans ${projection.historyScans} · xpWrites ${projection.xpWrites} · economyWrites ${projection.economyWrites} · profileWrites ${projection.profileWrites} · tariffWrites ${projection.tariffWrites} · styleWrites ${projection.styleWrites} — no XP/profile/tariff/style or commercial ledger writes.`,
    });
    appendAll(summary, revenue, netCosts, profit, cash, fleetNode, levelNode, separation);
    section.appendChild(summary);
  }
}

function renderMonths(doc, section, projection, ui, state) {
  const summary = projection.windowSummary;
  const summaryNode = createNode(doc, 'div', {
    id: 'company-months-summary',
    className: 'company-summary',
    attrs: {
      'data-window-months': String(projection.windowMonths),
      'data-max-months': String(projection.monthWindow.maxWindow),
      'data-available-months': String(summary.availableMonthCount),
      'data-no-data-months': String(summary.noDataMonthCount),
      'data-average-exact-from-sums': String(summary.averageExactFromSums),
      'data-average-profit-minor': summary.averageMonthlyProfitMinorUnits === null ? '' : String(summary.averageMonthlyProfitMinorUnits),
      'data-elapsed-periods': projection.monthWindow.totalElapsedPeriods === null ? '' : String(projection.monthWindow.totalElapsedPeriods),
    },
  });
  summaryNode.appendChild(createNode(doc, 'p', {
    className: 'company-line',
    text: `Simulated months · tick ${projection.tick} · window ${projection.windowMonths} simulated months (maximum ${projection.monthWindow.maxWindow}) · elapsed ${projection.monthWindow.totalElapsedPeriods ?? 'n/a'} simulated months · AVAILABLE ${summary.availableMonthCount} · NO_DATA ${summary.noDataMonthCount} (only elapsed simulation months are listed)`,
  }));
  summaryNode.appendChild(createNode(doc, 'p', {
    id: 'company-window-summary-line',
    className: 'company-line',
    attrs: {
      'data-revenue-minor': summary.revenueMinorUnits === null ? '' : String(summary.revenueMinorUnits),
      'data-net-cost-minor': summary.netCostMinorUnits === null ? '' : String(summary.netCostMinorUnits),
      'data-profit-minor': summary.profitMinorUnits === null ? '' : String(summary.profitMinorUnits),
    },
    text: `Window over ${summary.availableMonthCount} available simulated month(s): revenue ${summary.revenueDisplay} · net operating costs ${summary.netCostDisplay} · profit ${summary.profitLabel}; average monthly profit (exact profit sum / available months) = ${summary.averageMonthlyProfitDisplay}`,
  }));
  summaryNode.appendChild(createNode(doc, 'p', {
    className: 'company-hint',
    text: summary.note,
  }));
  section.appendChild(summaryNode);

  const selectorRow = createNode(doc, 'div', { className: 'company-selector-row' });
  const selectorLabel = createNode(doc, 'label', {
    text: 'Simulated month window',
    attrs: { for: 'company-window-select' },
  });
  const select = createNode(doc, 'select', {
    id: 'company-window-select',
    className: 'company-select',
    attrs: {
      'aria-label': 'Company simulated month window (default 12, maximum 24)',
      'data-company-window': String(state.windowMonths),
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
    const next = normalizeCompanyMonthWindow(Number(select.value), state.windowMonths);
    if (next === state.windowMonths) {
      select.value = String(state.windowMonths);
      return;
    }
    state.windowMonths = next;
    const target = ui.panel;
    if (target && target.isOpen) {
      const lastTick = target.stats().lastOutcome && Number.isInteger(target.stats().lastOutcome.tick)
        ? target.stats().lastOutcome.tick
        : 0;
      target.refresh(lastTick + COMPANY_UI_REFRESH_TICKS);
    }
  });
  selectorRow.appendChild(selectorLabel);
  selectorRow.appendChild(select);
  section.appendChild(selectorRow);

  const chart = projection.chart;
  const chartNode = createNode(doc, 'figure', {
    id: 'company-chart-months',
    className: 'company-chart',
    attrs: {
      'data-company-chart': chart.id,
      'data-period': chart.period,
      'data-unit': chart.unit,
      'data-observation-count': String(chart.observationCount),
      'data-window-months': String(chart.windowMonths),
    },
  });
  chartNode.appendChild(createNode(doc, 'figcaption', {
    className: 'company-chart-caption',
    text: `${chart.title} — period: ${chart.period} · unit: ${chart.unit} · observations: ${chart.observationCount} (same ordered month list as the table below)`,
  }));
  const plot = createNode(doc, 'div', {
    className: 'company-chart-bars',
    attrs: { role: 'list', 'aria-label': `${chart.title} chart by simulated month` },
  });
  let maxAbs = 1;
  for (const point of chart.points) {
    if (typeof point.value === 'number' && Number.isFinite(point.value)) {
      maxAbs = Math.max(maxAbs, Math.abs(point.value));
    }
  }
  for (const point of chart.points) {
    const row = createNode(doc, 'div', {
      id: `company-month-point-${safeIdPart(point.rowKey)}`,
      className: `company-point${point.state === 'NO_DATA' ? ' company-point-nodata' : ''}${point.profitIsNegative ? ' company-point-negative' : ''}${point.partial ? ' company-point-partial' : ''}`,
      attrs: {
        role: 'listitem',
        tabindex: '0',
        'data-company-point': point.rowKey,
        'data-state': point.state,
        'data-negative': String(point.profitIsNegative),
        'data-value': point.value === null ? '' : String(point.value),
        title: point.tooltip,
        'aria-label': point.tooltip,
      },
    });
    row.appendChild(createNode(doc, 'span', { className: 'company-point-label', text: point.label }));
    const track = createNode(doc, 'span', {
      className: 'company-bar-track',
      attrs: { 'aria-hidden': 'true' },
    });
    const fill = createNode(doc, 'span', {
      className: `company-bar-fill${point.profitIsNegative ? ' company-bar-negative' : ''}${point.state === 'NO_DATA' ? ' company-bar-nodata' : ''}`,
    });
    const width = typeof point.value === 'number' && Number.isFinite(point.value)
      ? Math.max(point.value === 0 ? 0 : 2, Math.round((Math.abs(point.value) / maxAbs) * 100))
      : 0;
    fill.setAttribute('style', `width:${width}%`);
    track.appendChild(fill);
    row.appendChild(track);
    row.appendChild(createNode(doc, 'span', {
      className: 'company-point-value',
      text: point.display,
    }));
    if (point.partial) {
      row.appendChild(createNode(doc, 'span', { className: 'company-point-note', text: 'PARTIAL' }));
    }
    plot.appendChild(row);
  }
  chartNode.appendChild(plot);
  section.appendChild(chartNode);

  const tableSpec = projection.tables.months;
  const scroll = createNode(doc, 'div', {
    className: 'company-table-scroll',
    attrs: {
      tabindex: '0',
      role: 'region',
      'aria-label': 'Company simulated months exact values table',
    },
  });
  const table = createNode(doc, 'table', {
    id: 'company-table-months',
    className: 'company-table',
    attrs: { tabindex: '0', 'data-company-table': tableSpec.kind, 'data-chart-id': chart.id },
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
      attrs: {
        'data-row-key': row.rowKey,
        'data-state': row.state,
        'data-negative': String(row.profitIsNegative),
      },
    });
    tr.appendChild(createNode(doc, 'th', { text: row.label, attrs: { scope: 'row' } }));
    tr.appendChild(createNode(doc, 'td', { text: row.state }));
    tr.appendChild(createNode(doc, 'td', { text: row.revenue }));
    tr.appendChild(createNode(doc, 'td', { text: row.netCost }));
    tr.appendChild(createNode(doc, 'td', { text: row.profit }));
    tr.appendChild(createNode(doc, 'td', { text: row.terminalRides }));
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  scroll.appendChild(table);
  section.appendChild(scroll);
}

function renderCosts(doc, section, projection) {
  const costs = projection.costs;
  const summary = createNode(doc, 'div', {
    id: 'company-costs-summary',
    className: 'company-summary',
    attrs: {
      'data-last-month-period-id': costs.lastMonthPeriodId ?? '',
      'data-last-month-state': costs.lastMonthState,
      'data-window-gross-categories-minor': costs.windowGrossCategoryMinorUnits === null ? '' : String(costs.windowGrossCategoryMinorUnits),
      'data-window-adjustments-minor': costs.windowAdjustmentMinorUnits === null ? '' : String(costs.windowAdjustmentMinorUnits),
      'data-window-net-cost-minor': costs.windowNetCostMinorUnits === null ? '' : String(costs.windowNetCostMinorUnits),
    },
  });
  summary.appendChild(createNode(doc, 'p', {
    className: 'company-line',
    text: `Window operating costs: categories ${costs.windowGrossCategoryDisplay} · signed adjustments ${formatMinorUnitsSda(costs.windowAdjustmentMinorUnits)} · net operating costs ${costs.windowNetCostDisplay}${costs.lastMonthLabel ? ` · last month ${costs.lastMonthLabel} (${costs.lastMonthState})` : ''}`,
  }));
  summary.appendChild(createNode(doc, 'p', { className: 'company-hint', text: costs.note }));
  section.appendChild(summary);

  const scroll = createNode(doc, 'div', {
    className: 'company-table-scroll',
    attrs: { tabindex: '0', role: 'region', 'aria-label': 'Company operating costs by category table' },
  });
  const table = createNode(doc, 'table', {
    id: 'company-table-costs',
    className: 'company-table',
    attrs: { tabindex: '0', 'data-company-table': 'COMPANY_COSTS' },
  });
  table.appendChild(createNode(doc, 'caption', {
    text: 'All seven company operating cost categories: last simulated month, exact window total and share of exact window category totals.',
  }));
  const thead = createNode(doc, 'thead');
  const headerRow = createNode(doc, 'tr');
  for (const label of ['Category', 'Last month', 'Window total', 'Share']) {
    headerRow.appendChild(createNode(doc, 'th', { text: label, attrs: { scope: 'col' } }));
  }
  thead.appendChild(headerRow);
  table.appendChild(thead);
  const tbody = createNode(doc, 'tbody');
  for (const row of costs.categories) {
    const tr = createNode(doc, 'tr', {
      attrs: {
        'data-cost-category': row.category,
        'data-last-month-minor': row.lastMonthMinorUnits === null ? '' : String(row.lastMonthMinorUnits),
        'data-window-total-minor': row.windowTotalMinorUnits === null ? '' : String(row.windowTotalMinorUnits),
        'data-share-numerator': row.share ? String(row.share.numeratorMinorUnits) : '',
        'data-share-denominator': row.share ? String(row.share.denominatorMinorUnits) : '',
        'data-share-ratio': row.share ? String(row.share.ratio) : '',
        'data-share-basis-points': row.share ? String(row.share.basisPoints) : '',
      },
    });
    tr.appendChild(createNode(doc, 'th', { text: row.category, attrs: { scope: 'row' } }));
    tr.appendChild(createNode(doc, 'td', { text: row.lastMonthDisplay }));
    tr.appendChild(createNode(doc, 'td', { text: row.windowTotalDisplay }));
    tr.appendChild(createNode(doc, 'td', { text: row.shareDisplay }));
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  scroll.appendChild(table);
  section.appendChild(scroll);
}

function renderLastRide(doc, section, projection, ui, state) {
  const ride = projection.lastCostedRide;
  const container = createNode(doc, 'div', {
    id: 'company-last-ride',
    className: 'company-card',
    attrs: {
      'data-state': ride.state,
      'data-reason': ride.reason ?? '',
      'data-ride-id': ride.rideId ?? '',
    },
  });
  if (ride.state === 'AVAILABLE') {
    container.appendChild(createNode(doc, 'p', {
      className: 'company-line company-card-title',
      text: `Last costed ride: ${ride.rideId} · ${ride.terminalState ?? 'unknown'} · tick ${ride.tick ?? 'n/a'} · month ${ride.monthPeriodId ?? 'n/a'}`,
    }));
    container.appendChild(createNode(doc, 'p', {
      className: 'company-line',
      text: `Revenue ${ride.revenueDisplay} · gross cost ${ride.grossCostDisplay} · signed adjustments ${ride.adjustmentDisplay} (${ride.adjustmentCount}) · net cost ${ride.netCostDisplay} · profit ${ride.profitLabel} · planned distance ${ride.plannedDistanceM ?? 'n/a'} m · incidents ${ride.incidentCount ?? 'n/a'} · schedule ${ride.costScheduleVersion ?? 'unknown'}`,
    }));
  } else {
    container.appendChild(createNode(doc, 'p', {
      className: 'company-line company-card-title',
      attrs: { 'data-last-ride-empty': ride.reason ?? 'NO_DATA' },
      text: `Last costed ride: no data (${ride.reason ?? 'NO_DATA'}). No ride cost or quantity is invented.`,
    }));
  }
  const list = createNode(doc, 'div', { id: 'company-last-ride-lines', className: 'company-lines' });
  for (const category of COMPANY_COST_CATEGORY_LIST) {
    const item = ride.categories[category];
    list.appendChild(createNode(doc, 'p', {
      id: `company-last-ride-line-${category}`,
      className: 'company-line company-ride-line',
      attrs: {
        'data-last-ride-category': category,
        'data-state': item.state,
        'data-present': String(item.present),
        'data-quantity': item.quantity === null ? '' : String(item.quantity),
        'data-unit': item.unit ?? '',
        'data-rate-minor': item.rateMinorUnits === null ? '' : String(item.rateMinorUnits),
        'data-amount-minor': item.amountMinorUnits === null ? '' : String(item.amountMinorUnits),
      },
      text: `${category}: ${item.display}${item.costModelVersion ? ` · model ${item.costModelVersion}` : ''}`,
    }));
  }
  container.appendChild(list);
  section.appendChild(container);
}

function renderInvestmentRow(doc, list, row, ui, state, handlers, kindLabel) {
  const safe = safeIdPart(row.id);
  const prefix = row.kind;
  const rowId = `company-${prefix}-row-${safe}`;
  const actionId = `company-${prefix}-action-${safe}`;
  const confirmId = `company-${prefix}-confirm-${safe}`;
  const confirmButtonId = `company-${prefix}-confirm-button-${safe}`;
  const cancelButtonId = `company-${prefix}-cancel-button-${safe}`;
  const reasonId = `company-${prefix}-reason-${safe}`;
  const rowNode = createNode(doc, 'div', {
    id: rowId,
    className: 'company-card',
    attrs: {
      [`data-${prefix}-id`]: row.id,
      'data-kind': row.kind,
      'data-state': row.state,
      'data-owned': String(row.owned),
      'data-pending': String(row.pending),
      'data-action-enabled': String(row.actionEnabled),
      'data-cost-minor': row.costMinorUnits === null ? '' : String(row.costMinorUnits),
      'data-required-level': row.requiredLevel === null ? '' : String(row.requiredLevel),
      'data-confirm-armed': 'false',
    },
  });
  rowNode.appendChild(createNode(doc, 'p', {
    className: 'company-line company-card-title',
    text: row.kind === 'offer'
      ? `${kindLabel} ${row.id} — class ${row.classId ?? 'unknown'} · cost ${row.costDisplay} · required company level ${row.requiredLevel ?? '?'}`
      : `${kindLabel} ${row.id} — category ${row.category ?? 'unknown'} · cost ${row.costDisplay} · required company level ${row.requiredLevel ?? '?'}`,
  }));
  rowNode.appendChild(createNode(doc, 'p', {
    className: 'company-line',
    attrs: { 'data-effect-display': row.effectDisplay ?? row.effect.display },
    text: row.kind === 'offer'
      ? `Effect: ${row.effect.display} · state: ${row.state}`
      : `Effect: ${row.effectDisplay} · state: ${row.state}`,
  }));
  if (row.kind === 'upgrade') {
    const modifierFields = row.modifier
      ? ` · modifier ${row.modifierEntryId ?? 'none'} status ${row.modifierStatus ?? 'unknown'}${row.effectiveFromMonthPeriodId ? ` · effective from simulated month ${row.effectiveFromMonthPeriodId} (tick ${row.effectiveFromTick ?? '?'})` : ''}${row.pending ? ' · pending until the next simulated month; historical cost entries are never rewritten' : ''}`
      : '';
    rowNode.appendChild(createNode(doc, 'p', {
      className: 'company-line',
      attrs: {
        'data-modifier-status': row.modifierStatus ?? '',
        'data-effective-from-tick': row.effectiveFromTick === null ? '' : String(row.effectiveFromTick),
        'data-effective-from-month': row.effectiveFromMonthPeriodId ?? '',
      },
      text: `Declared ${row.declaredEffectBasisPoints ?? '?'} bp · actual effective ${row.effectiveBasisPoints ?? '?'} bp · effect cap ${row.effectCapBasisPoints ?? '?'} bp${modifierFields}`,
    }));
  } else if (row.ownedPurchase) {
    rowNode.appendChild(createNode(doc, 'p', {
      className: 'company-line',
      text: `Owned purchase: vehicle ${row.ownedPurchase.vehicleId ?? 'unknown'} slot ${row.ownedPurchase.slot ?? '?'} at tick ${row.ownedPurchase.tick ?? '?'} · level ${row.ownedPurchase.companyLevelBefore ?? '?'} -> ${row.ownedPurchase.companyLevelAfter ?? '?'}`,
    }));
  }
  if (row.disabled) {
    rowNode.appendChild(createNode(doc, 'p', {
      id: reasonId,
      className: 'company-reason',
      attrs: {
        'data-disabled-reason': row.disabledReason ?? row.state,
        'data-disabled-detail': row.disabledDetail ?? '',
      },
      text: `Disabled action: ${row.disabledLabel ?? row.state}`,
    }));
  }

  const control = {
    id: row.id,
    kind: row.kind,
    key: `${row.kind}:${row.id}`,
    row: rowNode,
    actionButton: null,
    confirmGroup: null,
    confirmButton: null,
    cancelButton: null,
    ui,
  };
  state.controls.set(control.key, control);

  const actionLabel = row.kind === 'offer' ? 'Purchase…' : 'Upgrade…';
  const actionAria = row.kind === 'offer'
    ? `Purchase ${row.id} (${row.classId}) for ${row.costDisplay}${row.disabled ? ` — disabled: ${row.disabledLabel}` : '; requires explicit confirmation'}`
    : `Upgrade ${row.id} (${row.category}) for ${row.costDisplay}${row.disabled ? ` — disabled: ${row.disabledLabel}` : '; requires explicit confirmation'}`;
  const actionButton = ui.button(actionLabel, {
    id: actionId,
    className: 'settings-button company-action',
    disabled: row.disabled,
    ariaLabel: actionAria,
    attributes: {
      [`data-${prefix}-action`]: row.id,
      'data-action-enabled': String(row.actionEnabled),
      'aria-disabled': String(row.disabled),
      ...(row.disabled
        ? { 'data-disabled-reason': row.disabledReason ?? row.state, 'aria-describedby': reasonId }
        : {}),
    },
    ...(row.actionEnabled
      ? { onClick: () => handlers.armControl(control) }
      : {}),
  });
  control.actionButton = actionButton;
  rowNode.appendChild(actionButton);

  const confirmGroup = createNode(doc, 'div', {
    id: confirmId,
    className: 'company-confirm',
    attrs: {
      role: 'group',
      'aria-label': row.kind === 'offer'
        ? `Confirm purchase of ${row.id}`
        : `Confirm upgrade of ${row.id}`,
      [`data-${prefix}-confirm`]: row.id,
    },
  });
  confirmGroup.hidden = true;
  const confirmText = row.kind === 'offer'
    ? `Confirm purchase of ${row.id} (${row.classId}) for ${row.costDisplay}? Available cash ${handlers.cashDisplay}. This sends a real vehicle purchase only through the company evolution port.`
    : `Confirm upgrade ${row.id} (${row.category}) for ${row.costDisplay}? Declared ${row.declaredEffectBasisPoints ?? '?'} bp, actual effective ${row.effectiveBasisPoints ?? '?'} bp (cap ${row.effectCapBasisPoints ?? '?'} bp). The effect starts at the next simulated month; historical cost entries are not rewritten.`;
  confirmGroup.appendChild(createNode(doc, 'p', {
    className: 'company-confirm-text',
    text: confirmText,
  }));
  let submitted = false;
  const confirmButton = ui.button(row.kind === 'offer' ? 'Confirm purchase' : 'Confirm upgrade', {
    id: confirmButtonId,
    className: 'settings-button company-confirm-button',
    ariaLabel: row.kind === 'offer'
      ? `Confirm purchase of ${row.id} for ${row.costDisplay}`
      : `Confirm upgrade of ${row.id} for ${row.costDisplay}`,
    attributes: {
      [`data-${prefix}-confirm-button`]: row.id,
    },
    onClick: () => {
      if (submitted) return;
      submitted = true;
      handlers.sendInvestmentIntent(
        row.kind === 'offer' ? 'purchaseOffer' : 'purchaseUpgrade',
        row.kind === 'offer' ? { offerId: row.id } : { upgradeId: row.id },
      );
    },
  });
  const cancelButton = ui.button('Cancel', {
    id: cancelButtonId,
    className: 'settings-button company-cancel-button',
    ariaLabel: `Cancel ${row.kind === 'offer' ? 'purchase' : 'upgrade'} of ${row.id}`,
    attributes: {
      [`data-${prefix}-cancel-button`]: row.id,
    },
    onClick: () => handlers.cancelControl(control),
  });
  confirmGroup.appendChild(confirmButton);
  confirmGroup.appendChild(cancelButton);
  control.confirmGroup = confirmGroup;
  control.confirmButton = confirmButton;
  control.cancelButton = cancelButton;
  rowNode.appendChild(confirmGroup);
  list.appendChild(rowNode);
}

function renderInvestments(doc, section, projection, ui, state, handlers) {
  const investments = projection.investments;
  const summary = createNode(doc, 'div', {
    id: 'company-investments-summary',
    className: 'company-summary',
    attrs: {
      'data-offer-catalog-version': investments.offerCatalogVersion ?? '',
      'data-upgrade-catalog-version': investments.upgradeCatalogVersion ?? '',
      'data-level-table-version': investments.levelTableVersion ?? '',
      'data-current-level': String(investments.currentLevel),
      'data-cash-minor': investments.cashMinorUnits === null ? '' : String(investments.cashMinorUnits),
      'data-offers-count': String(investments.offersCount),
      'data-upgrades-count': String(investments.upgradesCount),
      'data-pending-modifiers': String(investments.pendingModifiers.length),
      'data-active-modifiers': String(investments.activeModifiers.length),
    },
  });
  summary.appendChild(createNode(doc, 'p', {
    className: 'company-line',
    text: `Commercial evolution: offers catalog ${investments.offerCatalogVersion ?? 'unknown'} (${investments.offersCount} offers) · upgrades catalog ${investments.upgradeCatalogVersion ?? 'unknown'} (${investments.upgradesCount} upgrades) · level table ${investments.levelTableVersion ?? 'unknown'} · company level ${investments.currentLevel} · cash ${investments.cashDisplay}`,
  }));
  summary.appendChild(createNode(doc, 'p', { className: 'company-hint', text: investments.note }));
  section.appendChild(summary);

  section.appendChild(createNode(doc, 'h4', { className: 'company-subtitle', text: COMPANY_PANEL_LABELS.OFFERS }));
  const offersList = createNode(doc, 'div', { id: 'company-offers-list', className: 'company-list' });
  for (const offer of investments.offers) {
    renderInvestmentRow(doc, offersList, offer, ui, state, handlers, 'Vehicle offer');
  }
  section.appendChild(offersList);

  section.appendChild(createNode(doc, 'h4', { className: 'company-subtitle', text: COMPANY_PANEL_LABELS.UPGRADES }));
  const upgradesList = createNode(doc, 'div', { id: 'company-upgrades-list', className: 'company-list' });
  for (const upgrade of investments.upgrades) {
    renderInvestmentRow(doc, upgradesList, upgrade, ui, state, handlers, 'Cost upgrade');
  }
  section.appendChild(upgradesList);

  section.appendChild(createNode(doc, 'h4', { className: 'company-subtitle', text: COMPANY_PANEL_LABELS.PENDING }));
  const pendingNode = createNode(doc, 'div', {
    id: 'company-pending-modifiers',
    className: 'company-lines',
    attrs: {
      'data-pending-count': String(investments.pendingModifiers.length),
      'data-active-count': String(investments.activeModifiers.length),
    },
  });
  if (investments.pendingModifiers.length === 0) {
    pendingNode.appendChild(createNode(doc, 'p', {
      className: 'company-line company-empty-line',
      text: 'Pending cost modifiers: none.',
    }));
  } else {
    for (const modifier of investments.pendingModifiers) {
      pendingNode.appendChild(createNode(doc, 'p', {
        id: `company-pending-modifier-${safeIdPart(modifier.modifierEntryId ?? modifier.upgradeId)}`,
        className: 'company-line',
        attrs: {
          'data-modifier-entry-id': modifier.modifierEntryId ?? '',
          'data-upgrade-id': modifier.upgradeId ?? '',
          'data-modifier-status': modifier.status ?? '',
          'data-effective-from-tick': modifier.effectiveFromTick === null ? '' : String(modifier.effectiveFromTick),
          'data-effective-from-month': modifier.effectiveFromMonthPeriodId ?? '',
        },
        text: `Pending ${modifier.modifierEntryId ?? 'modifier'} for ${modifier.upgradeId ?? 'unknown'} on ${modifier.category ?? 'unknown'}: effective ${modifier.effectiveBasisPoints ?? '?'} bp (declared ${modifier.declaredEffectBasisPoints ?? '?'} bp, cap ${modifier.effectCapBasisPoints ?? '?'} bp) · status ${modifier.status ?? 'unknown'} · starts at simulated month ${modifier.effectiveFromMonthPeriodId ?? '?'} (tick ${modifier.effectiveFromTick ?? '?'}); historical cost entries are never rewritten.`,
      }));
    }
  }
  section.appendChild(pendingNode);

  const action = projection.lastAction;
  const resultBox = createNode(doc, 'div', {
    id: 'company-action-result',
    className: 'company-action-result',
    attrs: {
      tabindex: '-1',
      role: 'region',
      'aria-label': 'Last investment action result',
      'data-action-present': action ? 'true' : 'false',
      'data-action-ok': action ? String(action.ok) : '',
      'data-action-code': action?.code ?? '',
      'data-action-status': action?.status ?? '',
      'data-action-reason': action?.reason ?? '',
      'data-action-target': action?.targetId ?? '',
      'data-action-detail': action?.detail ?? '',
      'data-action-kind': action?.kind ?? '',
    },
  });
  if (!action) {
    resultBox.appendChild(createNode(doc, 'p', {
      className: 'company-line company-empty-line',
      text: 'No investment action yet. Actions require explicit confirmation in this panel.',
    }));
  } else if (action.ok) {
    resultBox.appendChild(createNode(doc, 'p', {
      className: 'company-line company-action-ok',
      text: `Accepted ${action.code}: ${action.detail ?? 'no detail'}`,
    }));
  } else if (action.status === 'ERROR') {
    resultBox.appendChild(createNode(doc, 'p', {
      className: 'company-line company-action-refused',
      text: `Error ${action.code}${action.reason && action.reason !== action.code ? ` [${action.reason}]` : ''}: ${action.detail ?? 'no detail provided'} (ledger and fleet unchanged)`,
    }));
  } else {
    resultBox.appendChild(createNode(doc, 'p', {
      className: 'company-line company-action-refused',
      text: `Refused ${action.code}${action.reason && action.reason !== action.code ? ` [${action.reason}]` : ''}: ${action.detail ?? 'no detail provided'}${action.unchanged ? ' (ledger and fleet unchanged)' : ''}`,
    }));
  }
  section.appendChild(resultBox);
}

function renderCompanyProjection(projection, ui, state, handlers) {
  const doc = ui.doc;
  state.controls.clear();
  ui.clear();
  if (!projection || projection.ok !== true) {
    renderFailure(projection, ui, state);
    return;
  }
  const indicatorsSection = createNode(doc, 'section', {
    id: 'company-section-indicators',
    className: 'company-section',
    attrs: { 'data-company-section': 'indicators' },
  });
  indicatorsSection.appendChild(createNode(doc, 'h3', { className: 'company-section-title', text: COMPANY_PANEL_LABELS.INDICATORS }));
  renderIndicators(doc, indicatorsSection, projection);
  ui.add(indicatorsSection);

  const monthsSection = createNode(doc, 'section', {
    id: 'company-section-months',
    className: 'company-section',
    attrs: { 'data-company-section': 'months' },
  });
  monthsSection.appendChild(createNode(doc, 'h3', { className: 'company-section-title', text: COMPANY_PANEL_LABELS.MONTHS }));
  renderMonths(doc, monthsSection, projection, ui, state);
  ui.add(monthsSection);

  const costsSection = createNode(doc, 'section', {
    id: 'company-section-costs',
    className: 'company-section',
    attrs: { 'data-company-section': 'costs' },
  });
  costsSection.appendChild(createNode(doc, 'h3', { className: 'company-section-title', text: COMPANY_PANEL_LABELS.COSTS }));
  renderCosts(doc, costsSection, projection);
  costsSection.appendChild(createNode(doc, 'h4', { className: 'company-subtitle', text: COMPANY_PANEL_LABELS.LAST_RIDE }));
  renderLastRide(doc, costsSection, projection, ui, state);
  ui.add(costsSection);

  const investmentsSection = createNode(doc, 'section', {
    id: 'company-section-investments',
    className: 'company-section',
    attrs: { 'data-company-section': 'investments' },
  });
  investmentsSection.appendChild(createNode(doc, 'h3', { className: 'company-section-title', text: COMPANY_PANEL_LABELS.INVESTMENTS }));
  renderInvestments(doc, investmentsSection, projection, ui, state, handlers);
  ui.add(investmentsSection);
}

/* -------------------------------------------------------------------------- */
/* Panel wrapper on the shared PBI 336 host                                   */
/* -------------------------------------------------------------------------- */

function skippedClosedOutcome() {
  return cloneFreeze({
    code: COMPANY_UI_CODES.SKIPPED_CLOSED,
    reads: 0,
    renders: 0,
    changed: false,
    tick: null,
  });
}

/**
 * Mount the single accessible Company dialog on the shared panel host. The
 * host owns focus/Escape/pause policy and the <=10 Hz refresh gate; this
 * wrapper owns only the selected month window and the in-panel confirmation
 * DOM state. Available investment actions never fire on the first click: they
 * arm an explicit native Confirm/Cancel group, and only Confirm sends the
 * real evolution intent.
 */
export function createCompanyPanel(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createCompanyPanel requires { host, service }');
  const { host, service } = options;
  if (!host || typeof host.createPanel !== 'function') {
    throw new TypeError('createCompanyPanel requires a panel host (createPanel)');
  }
  if (!service || typeof service.read !== 'function' || typeof service.stats !== 'function'
    || typeof service.purchaseOffer !== 'function' || typeof service.purchaseUpgrade !== 'function') {
    throw new TypeError('createCompanyPanel requires the company UI service');
  }
  const state = {
    windowMonths: normalizeCompanyMonthWindow(options.windowMonths ?? COMPANY_PANEL_DEFAULT_MONTH_WINDOW),
    panel: null,
    reads: 0,
    renders: 0,
    controls: new Map(),
  };

  let panel = null;

  function disarmAll() {
    for (const control of state.controls.values()) {
      if (control.confirmGroup) control.confirmGroup.hidden = true;
      if (control.actionButton) control.actionButton.hidden = false;
      control.row.setAttribute('data-confirm-armed', 'false');
    }
  }

  function armControl(control) {
    if (!control || !control.confirmGroup || !control.actionButton) return;
    disarmAll();
    control.actionButton.hidden = true;
    control.confirmGroup.hidden = false;
    control.row.setAttribute('data-confirm-armed', 'true');
    control.ui.setStatus(`Confirmation required — ${control.kind === 'offer' ? 'purchase offer' : 'upgrade'} ${control.id}. Choose Confirm or Cancel; no action is sent until you confirm.`);
    if (control.confirmButton && typeof control.confirmButton.focus === 'function') {
      control.confirmButton.focus();
    }
  }

  function cancelControl(control) {
    if (!control) return;
    if (control.confirmGroup) control.confirmGroup.hidden = true;
    if (control.actionButton) {
      control.actionButton.hidden = false;
      if (typeof control.actionButton.focus === 'function') control.actionButton.focus();
    }
    control.row.setAttribute('data-confirm-armed', 'false');
    control.ui.setStatus(`Cancelled — no ${control.kind === 'offer' ? 'purchase' : 'upgrade'} was sent for ${control.id}.`);
  }

  function focusAfterAction() {
    if (!panel) return;
    const doc = panel.dialog.ownerDocument || null;
    const result = doc && typeof doc.getElementById === 'function'
      ? doc.getElementById('company-action-result')
      : null;
    if (result && typeof result.focus === 'function') {
      result.focus();
      return;
    }
    if (panel.closeButton && typeof panel.closeButton.focus === 'function') {
      panel.closeButton.focus();
    }
  }

  function sendInvestmentIntent(intentName, payload) {
    if (!panel || !panel.isOpen) return skippedClosedOutcome();
    const outcome = panel.sendIntent(intentName, payload);
    const lastTick = panel.stats().lastOutcome && Number.isInteger(panel.stats().lastOutcome.tick)
      ? panel.stats().lastOutcome.tick
      : 0;
    panel.refresh(lastTick + COMPANY_UI_REFRESH_TICKS);
    focusAfterAction();
    return outcome;
  }

  const handlers = {
    armControl,
    cancelControl,
    sendInvestmentIntent,
    get cashDisplay() {
      return state.cashDisplay ?? 'no data';
    },
  };

  const intents = {
    purchaseOffer: (payload) => service.purchaseOffer(payload),
    purchaseUpgrade: (payload) => service.purchaseUpgrade(payload),
  };

  panel = host.createPanel({
    id: typeof options.id === 'string' && options.id ? options.id : COMPANY_PANEL_ID,
    title: COMPANY_PANEL_LABELS.TITLE,
    description: COMPANY_PANEL_LABELS.DESCRIPTION,
    trigger: {
      label: COMPANY_PANEL_LABELS.TRIGGER,
      id: 'company-trigger',
      className: 'panel-trigger company-trigger',
      ...(options.triggerParent ? { parent: options.triggerParent } : {}),
    },
    read: (args) => {
      state.reads += 1;
      const projection = service.read({
        tick: args && args.tick !== undefined && args.tick !== null ? args.tick : undefined,
        months: state.windowMonths,
      });
      state.cashDisplay = projection && projection.ok === true
        ? projection.investments.cashDisplay
        : 'no data';
      return projection;
    },
    render: (projection, ui) => {
      state.renders += 1;
      renderCompanyProjection(projection, ui, state, handlers);
    },
    intents,
  });

  const wrapper = {
    version: COMPANY_PANEL_VERSION,
    id: panel.id,
    panel,
    service,
    get windowMonths() {
      return state.windowMonths;
    },
    setWindowMonths(months) {
      if (!panel.isOpen) return skippedClosedOutcome();
      const next = normalizeCompanyMonthWindow(months, state.windowMonths);
      if (next === state.windowMonths) return panel.stats().lastOutcome ?? null;
      state.windowMonths = next;
      const lastTick = panel.stats().lastOutcome && Number.isInteger(panel.stats().lastOutcome.tick)
        ? panel.stats().lastOutcome.tick
        : 0;
      return panel.refresh(lastTick + COMPANY_UI_REFRESH_TICKS);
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
        economyWrites: 0,
        profileWrites: 0,
        tariffWrites: 0,
        styleWrites: 0,
        globalListeners: 0,
      });
    },
    dispose() {
      state.controls.clear();
      return panel.dispose();
    },
  };
  return Object.freeze(wrapper);
}
