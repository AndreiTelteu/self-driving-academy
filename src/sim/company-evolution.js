/**
 * Company evolution: reinvested-profit level, versioned offers, cost upgrades,
 * pending cost modifiers and atomic refusals over existing finance/fleet/actor
 * ports (PBI 327, ECONOMY.md §9).
 *
 * Invariants: pure CPU ES module; no renderer, browser globals, wall clock,
 * timers, network or unseeded randomness. Company level is a pure function of
 * `min(investmentMinorUnits, profitHighWaterMinorUnits)` against a versioned
 * table; investments and profit high-water are monotonic, so losses never
 * lower the level and profit alone never raises it. This module never imports
 * or writes PlayerProgress/XP, driving-profile, commercial revenue ledger,
 * review, KPI or tariff stores and never publishes a profile version. Upgrade
 * modifiers affect company operating cost lines only through a derived
 * versioned cost schedule in the existing company finance ledger; historical
 * cost entries and months are never rewritten. Vehicle purchases add one taxi
 * to the same real fleet registry through the injected fleet/actor port and
 * spend cash as a separate company investment, atomically from the caller's
 * observable perspective.
 *
 * Authored provisional calibration (explicitly versioned, not market data):
 * - level table `company-levels-v1`: 0 / 500,000 / 1,500,000 / 3,500,000 /
 *   7,000,000 / 12,000,000 minor units (0 / 5,000 / 15,000 / 35,000 / 70,000 /
 *   120,000 SDA reinvested);
 * - vehicle offer catalog `company-vehicle-offers-v1`: six one-time offers
 *   (`sedan`/`compact` from the fleet class catalog);
 * - cost-upgrade catalog `company-cost-upgrades-v1`: five upgrades, declared
 *   effect 5,000–10,000 basis points; actual reduction is explicitly capped at
 *   50% (5,000 basis points) per category.
 *
 * Contract: `createCompanyEvolution(options)` returns `purchaseOffer`,
 * `purchaseVehicleOffer`, `purchaseUpgrade`, `companyLevel`,
 * `companyLevelDetails`, `costModifiers`, `pendingCostModifiers`,
 * `activeCostModifiers`, `getPurchase`, `purchases`, `getUpgrade`, `upgrades`,
 * `investmentJournal`, `modifiers`, `offers`, `upgradeCatalog`, `readModel`,
 * `sync`, `advanceTo`, `setTick`, `recordRideCost`, `applyFixedCosts`,
 * `snapshot`, `restore`, `reset`, `stats`, `tick` and `dispose`.
 * Ports: company finance ledger (`totals`, `tick`, `activeCostScheduleVersion`,
 * `schedule`, `registerCostSchedule`, `setActiveCostSchedule`,
 * `recordInvestment`, `getInvestment`, `investments`) and a fleet/actor port
 * (`counts`, `get`, `spawnTaxi`, `removeTaxi`, optional `getActor`/`list`).
 * Composition adapters: `createFleetRegistryEvolutionPort`,
 * `createFleetActorsEvolutionPort` and `createCompanyEvolutionComposition`.
 */

import {
  DEFAULT_ECONOMY_CLOCK_CONFIG,
  ECONOMY_CLOCK_TICK_HZ,
  createEconomyClockConfig,
  economyMonthPeriodAtTick,
  economyNextMonthStartTick,
} from './economy-clock.js';
import {
  ECONOMY_CURRENCY,
  ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR,
} from './economy-tariff.js';
import {
  COMPANY_COST_CATEGORY_LIST,
  COMPANY_FINANCE_SCHEMA_VERSION,
  COMPANY_FINANCE_VERSION,
  COMPANY_INVESTMENT_KINDS,
  DEFAULT_COMPANY_COST_SCHEDULE,
  createCompanyCostSchedule,
  monthPeriodIdFor,
} from './company-finance.js';
import {
  FLEET_CLASS_IDS,
  FLEET_LIMITS,
  fleetClassCompatible,
} from './fleet-registry.js';

export const COMPANY_EVOLUTION_VERSION = '327-company-evolution-v1';
export const COMPANY_EVOLUTION_SCHEMA_VERSION = 1;
export const COMPANY_EVOLUTION_UNITS = 'SI';
export const COMPANY_EVOLUTION_TICK_HZ = ECONOMY_CLOCK_TICK_HZ;
export const COMPANY_EVOLUTION_CURRENCY = ECONOMY_CURRENCY;
export const COMPANY_EVOLUTION_CURRENCY_MINOR_UNITS_PER_MAJOR =
  ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR;

export const COMPANY_LEVEL_TABLE_VERSION = 'company-levels-v1';
export const COMPANY_VEHICLE_OFFER_CATALOG_VERSION = 'company-vehicle-offers-v1';
export const COMPANY_COST_UPGRADE_CATALOG_VERSION = 'company-cost-upgrades-v1';
export const COMPANY_COST_MODIFIER_ENTRY_KIND = 'COMPANY_COST_MODIFIER_ENTRY';
export const COMPANY_COST_MODIFIER_ENTRY_VERSION = 'company-cost-modifier-v1';
export const COMPANY_COST_MODIFIER_CAP_BASIS_POINTS = 5_000;
export const COMPANY_COST_MODIFIER_DECLARED_MIN_BASIS_POINTS = 5_000;
export const COMPANY_COST_MODIFIER_DECLARED_MAX_BASIS_POINTS = 10_000;

export const COMPANY_EVOLUTION_LIMITS = Object.freeze({
  maxOffers: 32,
  defaultMaxUpgrades: 32,
  defaultMaxJournalEntries: 512,
  hardMaxJournalEntries: 4096,
  defaultMaxModifierEntries: 64,
  hardMaxModifierEntries: 256,
  maxLevels: 32,
  maxCodeUnits: 512,
  maxVersionCodeUnits: 128,
  maxMinorUnits: 1_000_000_000_000_000,
  maxBasisPoints: 10_000,
  maxTaxis: FLEET_LIMITS.taxisMaximum,
});

export const COMPANY_EVOLUTION_DEFAULTS = Object.freeze({
  tick: 0,
  epochStartTick: 0,
  epochIndex: 0,
  maxJournalEntries: COMPANY_EVOLUTION_LIMITS.defaultMaxJournalEntries,
  maxModifierEntries: COMPANY_EVOLUTION_LIMITS.defaultMaxModifierEntries,
  baseCostScheduleVersion: DEFAULT_COMPANY_COST_SCHEDULE.costScheduleVersion,
});

/** Closed refusal vocabulary for every purchase/upgrade operation. */
export const COMPANY_EVOLUTION_REFUSAL_REASONS = Object.freeze({
  INSUFFICIENT_CASH: 'INSUFFICIENT_CASH',
  LEVEL_REQUIRED: 'LEVEL_REQUIRED',
  ALREADY_OWNED: 'ALREADY_OWNED',
  FLEET_UNAVAILABLE: 'FLEET_UNAVAILABLE',
  FLEET_CAPACITY: 'FLEET_CAPACITY',
  FLEET_REFUSED: 'FLEET_REFUSED',
  LEDGER_REJECTED: 'LEDGER_REJECTED',
  INVALID_OFFER: 'INVALID_OFFER',
  INVALID_INPUT: 'INVALID_INPUT',
});
const REFUSAL_REASON_SET = new Set(Object.values(COMPANY_EVOLUTION_REFUSAL_REASONS));

/** Closed thrown error reasons (construction, snapshot/restore, disposal). */
export const COMPANY_EVOLUTION_ERROR_REASONS = Object.freeze({
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_LEVEL_TABLE: 'INVALID_LEVEL_TABLE',
  INVALID_CATALOG: 'INVALID_CATALOG',
  INVALID_SCHEDULE: 'INVALID_SCHEDULE',
  DISPOSED: 'DISPOSED',
  SNAPSHOT_INVALID: 'SNAPSHOT_INVALID',
  SNAPSHOT_VERSION: 'SNAPSHOT_VERSION',
  RESTORE_NOT_EMPTY: 'RESTORE_NOT_EMPTY',
  FINANCE_MISMATCH: 'FINANCE_MISMATCH',
  FLEET_MISMATCH: 'FLEET_MISMATCH',
});
const ERROR_REASON_SET = new Set(Object.values(COMPANY_EVOLUTION_ERROR_REASONS));

/** Structural zero side effects: no XP, profile, physics, tariff or economy writes. */
export const COMPANY_EVOLUTION_SIDE_EFFECTS = Object.freeze({
  historyScans: 0,
  xpWrites: 0,
  xpDebits: 0,
  xpCredits: 0,
  profileWrites: 0,
  drivingProfileVersions: 0,
  levelWrites: 0,
  playerLevelWrites: 0,
  physicsWrites: 0,
  tariffWrites: 0,
  kpiWrites: 0,
  reviewWrites: 0,
  revenueLedgerWrites: 0,
  economyWrites: 0,
  profileStoreWrites: 0,
});

export const COMPANY_EVOLUTION_COUNTER_KEYS = Object.freeze([
  'purchasesAccepted',
  'purchasesRefused',
  'upgradesAccepted',
  'upgradesRefused',
  'investmentJournalWrites',
  'modifierEntryWrites',
  'scheduleApplications',
  'syncs',
  'journalEvictions',
  'modifierEvictions',
]);

export class CompanyEvolutionError extends Error {
  constructor(message, reason, details) {
    super(message);
    this.name = 'CompanyEvolutionError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

const ERROR_REASON = COMPANY_EVOLUTION_ERROR_REASONS;
const REFUSAL = COMPANY_EVOLUTION_REFUSAL_REASONS;
const LIMITS = COMPANY_EVOLUTION_LIMITS;
const MAX_MINOR = LIMITS.maxMinorUnits;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EMPTY = Object.freeze([]);

/* -------------------------------------------------------------------------- */
/* Generic validation helpers                                                  */
/* -------------------------------------------------------------------------- */

function fail(reason, message, details) {
  if (!ERROR_REASON_SET.has(reason)) {
    throw new Error(`unknown CompanyEvolutionError reason ${reason}`);
  }
  throw new CompanyEvolutionError(message, reason, details);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function inspectPlainRecord(value, path, reason = ERROR_REASON.INVALID_INPUT) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(reason, `${path}: expected a plain object`);
  }
  if (!isPlainObject(value)) {
    fail(ERROR_REASON.INVALID_INPUT, `${path}: expected a plain object`);
  }
  let symbols;
  try {
    symbols = Object.getOwnPropertySymbols(value);
  } catch {
    fail(reason, `${path}: expected a plain object`);
  }
  if (symbols.length > 0) {
    fail(reason, `${path}: symbol keys are not allowed`);
  }
  let names;
  try {
    names = Object.getOwnPropertyNames(value);
  } catch {
    fail(reason, `${path}: expected a plain object`);
  }
  for (const key of names) {
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      fail(reason, `${path}.${key}: is not inspectable`);
    }
    if (!descriptor) continue;
    if (descriptor.get || descriptor.set) {
      fail(reason, `${path}.${key}: accessor properties are not allowed`);
    }
    if (!descriptor.enumerable) {
      fail(reason, `${path}.${key}: non-enumerable properties are not allowed`);
    }
  }
  return value;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key) && object[key] !== undefined;
}

function checkAllowedKeys(record, allowedKeys, path, reason = ERROR_REASON.INVALID_INPUT) {
  const allowed = allowedKeys instanceof Set ? allowedKeys : new Set(allowedKeys);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      fail(reason, `${path}.${key}: unknown field`, { field: key });
    }
  }
}

function requireFields(record, keys, path, reason = ERROR_REASON.INVALID_INPUT) {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) {
      fail(reason, `${path}.${key}: is required`, { field: key });
    }
  }
}

function readNonNegativeSafeInteger(value, path, reason = ERROR_REASON.INVALID_INPUT) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(reason, `${path}: expected a non-negative safe integer`);
  }
  return value;
}

function readPositiveSafeInteger(value, path, reason = ERROR_REASON.INVALID_INPUT) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail(reason, `${path}: expected a positive safe integer`);
  }
  return value;
}

function readBoundedString(value, path, maxLength = LIMITS.maxCodeUnits, reason = ERROR_REASON.INVALID_INPUT) {
  if (typeof value !== 'string') fail(reason, `${path}: expected a string`);
  if (value.length === 0 || value.trim().length === 0) {
    fail(reason, `${path}: must not be empty`);
  }
  if (value.length > maxLength) {
    fail(reason, `${path}: exceeds ${maxLength} UTF-16 code units`);
  }
  if (CONTROL_CHARS.test(value)) {
    fail(reason, `${path}: control characters are not allowed`);
  }
  return value;
}

function readVersion(value, path, reason = ERROR_REASON.INVALID_INPUT) {
  return readBoundedString(value, path, LIMITS.maxVersionCodeUnits, reason);
}

function readMinorNonNegative(value, path, reason = ERROR_REASON.INVALID_INPUT) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(reason, `${path}: expected a non-negative integer minor-unit amount`);
  }
  if (value > MAX_MINOR) fail(reason, `${path}: exceeds ${MAX_MINOR} minor units`);
  return value;
}

function readMinorPositive(value, path, reason = ERROR_REASON.INVALID_INPUT) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail(reason, `${path}: expected a positive integer minor-unit amount`);
  }
  if (value > MAX_MINOR) fail(reason, `${path}: exceeds ${MAX_MINOR} minor units`);
  return value;
}

function readBoolean(value, path, reason = ERROR_REASON.INVALID_INPUT) {
  if (typeof value !== 'boolean') fail(reason, `${path}: expected a boolean`);
  return value;
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  }
  if (!Object.isFrozen(value)) Object.freeze(value);
  return value;
}

function freezeArray(items) {
  return Object.freeze(items.slice());
}

function plainEqual(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!plainEqual(left[index], right[index])) return false;
    }
    return true;
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
      if (!plainEqual(left[key], right[key])) return false;
    }
    return true;
  }
  return false;
}

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

/** Stable FNV-1a 64-bit hex digest (pure, deterministic). */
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

function roundRatioHalfUp(numerator, denominator) {
  if (denominator <= 0n) fail(ERROR_REASON.INVALID_INPUT, 'rounding: invalid denominator');
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder === 0n) return quotient;
  return remainder * 2n >= denominator ? quotient + 1n : quotient;
}

/* -------------------------------------------------------------------------- */
/* Versioned catalogs                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Validate and freeze a versioned company level threshold table. Thresholds are
 * non-negative integer minor units, start at 0 and strictly increase; level 1
 * is the first threshold.
 */
export function createCompanyLevelTable(input) {
  inspectPlainRecord(input, 'levelTable', ERROR_REASON.INVALID_LEVEL_TABLE);
  checkAllowedKeys(
    input,
    ['levelTableVersion', 'thresholdsMinorUnits'],
    'levelTable',
    ERROR_REASON.INVALID_LEVEL_TABLE,
  );
  requireFields(
    input,
    ['levelTableVersion', 'thresholdsMinorUnits'],
    'levelTable',
    ERROR_REASON.INVALID_LEVEL_TABLE,
  );
  const levelTableVersion = readVersion(
    input.levelTableVersion,
    'levelTable.levelTableVersion',
    ERROR_REASON.INVALID_LEVEL_TABLE,
  );
  const raw = input.thresholdsMinorUnits;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > LIMITS.maxLevels) {
    fail(
      ERROR_REASON.INVALID_LEVEL_TABLE,
      `levelTable.thresholdsMinorUnits: expected 1-${LIMITS.maxLevels} thresholds`,
    );
  }
  const thresholds = [];
  let previous = -1;
  for (let index = 0; index < raw.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(raw, index)) {
      fail(ERROR_REASON.INVALID_LEVEL_TABLE, `levelTable.thresholdsMinorUnits[${index}]: sparse array`);
    }
    const value = readMinorNonNegative(
      raw[index],
      `levelTable.thresholdsMinorUnits[${index}]`,
      ERROR_REASON.INVALID_LEVEL_TABLE,
    );
    if (index === 0 && value !== 0) {
      fail(ERROR_REASON.INVALID_LEVEL_TABLE, 'levelTable.thresholdsMinorUnits[0]: must be 0');
    }
    if (value <= previous) {
      fail(ERROR_REASON.INVALID_LEVEL_TABLE, 'levelTable.thresholdsMinorUnits: must strictly increase');
    }
    previous = value;
    thresholds.push(value);
  }
  const levels = [];
  for (let index = 0; index < thresholds.length; index += 1) levels.push(index + 1);
  return deepFreeze({
    levelTableVersion,
    thresholdsMinorUnits: freezeArray(thresholds),
    levels: freezeArray(levels),
    maxLevel: thresholds.length,
  });
}

/**
 * Authored provisional V1 level table (not market data): 0 / 5,000 / 15,000 /
 * 35,000 / 70,000 / 120,000 SDA reinvested (minor units × 100).
 */
export const DEFAULT_COMPANY_LEVEL_TABLE = createCompanyLevelTable({
  levelTableVersion: COMPANY_LEVEL_TABLE_VERSION,
  thresholdsMinorUnits: [
    0,
    500_000,
    1_500_000,
    3_500_000,
    7_000_000,
    12_000_000,
  ],
});

/** Pure level lookup for a reinvested-profit amount in minor units. */
export function levelForReinvestedProfitMinorUnits(
  reinvestedProfitMinorUnitsInput,
  levelTable = DEFAULT_COMPANY_LEVEL_TABLE,
) {
  const reinvested = readMinorNonNegative(
    reinvestedProfitMinorUnitsInput,
    'reinvestedProfitMinorUnits',
  );
  const table = levelTable === DEFAULT_COMPANY_LEVEL_TABLE
    ? levelTable
    : createCompanyLevelTable(levelTable);
  let level = 1;
  for (let index = 0; index < table.thresholdsMinorUnits.length; index += 1) {
    if (reinvested >= table.thresholdsMinorUnits[index]) level = index + 1;
    else break;
  }
  return level;
}

/**
 * Pure company level formula:
 * `reinvested = min(investmentMinorUnits, profitHighWaterMinorUnits)`;
 * `level = levelFor(reinvested)`.
 */
export function computeCompanyLevel(input, levelTable = DEFAULT_COMPANY_LEVEL_TABLE) {
  inspectPlainRecord(input, 'companyLevelInput');
  checkAllowedKeys(input, ['investmentMinorUnits', 'profitHighWaterMinorUnits'], 'companyLevelInput');
  requireFields(input, ['investmentMinorUnits', 'profitHighWaterMinorUnits'], 'companyLevelInput');
  const investmentMinorUnits = readMinorNonNegative(
    input.investmentMinorUnits,
    'companyLevelInput.investmentMinorUnits',
  );
  const profitHighWaterMinorUnits = readMinorNonNegative(
    input.profitHighWaterMinorUnits,
    'companyLevelInput.profitHighWaterMinorUnits',
  );
  const table = levelTable === DEFAULT_COMPANY_LEVEL_TABLE
    ? levelTable
    : createCompanyLevelTable(levelTable);
  const reinvestedProfitMinorUnits = Math.min(investmentMinorUnits, profitHighWaterMinorUnits);
  const level = levelForReinvestedProfitMinorUnits(reinvestedProfitMinorUnits, table);
  const nextThreshold = level < table.maxLevel
    ? table.thresholdsMinorUnits[level]
    : null;
  return deepFreeze({
    levelTableVersion: table.levelTableVersion,
    level,
    maxLevel: table.maxLevel,
    reinvestedProfitMinorUnits,
    investmentMinorUnits,
    profitHighWaterMinorUnits,
    nextLevelThresholdMinorUnits: nextThreshold,
    finalLevel: level === table.maxLevel,
  });
}

/** Validate and freeze a versioned vehicle offer catalog. */
export function createVehicleOfferCatalog(input) {
  inspectPlainRecord(input, 'offerCatalog', ERROR_REASON.INVALID_CATALOG);
  checkAllowedKeys(input, ['catalogVersion', 'offers'], 'offerCatalog', ERROR_REASON.INVALID_CATALOG);
  requireFields(input, ['catalogVersion', 'offers'], 'offerCatalog', ERROR_REASON.INVALID_CATALOG);
  const catalogVersion = readVersion(
    input.catalogVersion,
    'offerCatalog.catalogVersion',
    ERROR_REASON.INVALID_CATALOG,
  );
  if (!Array.isArray(input.offers) || input.offers.length === 0
    || input.offers.length > LIMITS.maxOffers) {
    fail(
      ERROR_REASON.INVALID_CATALOG,
      `offerCatalog.offers: expected 1-${LIMITS.maxOffers} offers`,
    );
  }
  const seen = new Set();
  const offers = [];
  for (let index = 0; index < input.offers.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(input.offers, index)) {
      fail(ERROR_REASON.INVALID_CATALOG, `offerCatalog.offers[${index}]: sparse array`);
    }
    const raw = input.offers[index];
    const path = `offerCatalog.offers[${index}]`;
    inspectPlainRecord(raw, path, ERROR_REASON.INVALID_CATALOG);
    checkAllowedKeys(
      raw,
      ['offerId', 'classId', 'costMinorUnits', 'requiredLevel'],
      path,
      ERROR_REASON.INVALID_CATALOG,
    );
    requireFields(raw, ['offerId', 'classId', 'costMinorUnits', 'requiredLevel'], path, ERROR_REASON.INVALID_CATALOG);
    const offerId = readBoundedString(raw.offerId, `${path}.offerId`, LIMITS.maxVersionCodeUnits, ERROR_REASON.INVALID_CATALOG);
    if (seen.has(offerId)) {
      fail(ERROR_REASON.INVALID_CATALOG, `${path}.offerId: duplicate offer id ${offerId}`);
    }
    seen.add(offerId);
    const classId = raw.classId;
    if (typeof classId !== 'string' || !FLEET_CLASS_IDS.includes(classId)
      || !fleetClassCompatible('TAXI', classId)) {
      fail(ERROR_REASON.INVALID_CATALOG, `${path}.classId: expected a compatible fleet class`);
    }
    const costMinorUnits = readMinorPositive(raw.costMinorUnits, `${path}.costMinorUnits`, ERROR_REASON.INVALID_CATALOG);
    const requiredLevel = readPositiveSafeInteger(raw.requiredLevel, `${path}.requiredLevel`, ERROR_REASON.INVALID_CATALOG);
    offers.push(deepFreeze({ offerId, classId, costMinorUnits, requiredLevel }));
  }
  return deepFreeze({
    catalogVersion,
    count: offers.length,
    offers: freezeArray(offers),
  });
}

/** Authored provisional V1 vehicle offer catalog: six one-time offers. */
export const DEFAULT_VEHICLE_OFFER_CATALOG = createVehicleOfferCatalog({
  catalogVersion: COMPANY_VEHICLE_OFFER_CATALOG_VERSION,
  offers: [
    { offerId: 'offer-compact-city', classId: 'compact', costMinorUnits: 500_000, requiredLevel: 1 },
    { offerId: 'offer-sedan-city', classId: 'sedan', costMinorUnits: 750_000, requiredLevel: 1 },
    { offerId: 'offer-compact-club', classId: 'compact', costMinorUnits: 1_500_000, requiredLevel: 2 },
    { offerId: 'offer-sedan-club', classId: 'sedan', costMinorUnits: 2_500_000, requiredLevel: 3 },
    { offerId: 'offer-compact-pro', classId: 'compact', costMinorUnits: 4_000_000, requiredLevel: 4 },
    { offerId: 'offer-sedan-pro', classId: 'sedan', costMinorUnits: 6_000_000, requiredLevel: 5 },
  ],
});

/**
 * Explicit resolution of declared upgrade effect range (5,000–10,000 bp) vs the
 * 50% (5,000 bp) cap on actual reduction: declared is validated in range and
 * actual effective reduction is `min(declared, 5,000)`.
 */
export function resolveEffectiveReductionBasisPoints(declaredEffectBasisPointsInput) {
  if (typeof declaredEffectBasisPointsInput !== 'number'
    || !Number.isSafeInteger(declaredEffectBasisPointsInput)
    || declaredEffectBasisPointsInput < COMPANY_COST_MODIFIER_DECLARED_MIN_BASIS_POINTS
    || declaredEffectBasisPointsInput > COMPANY_COST_MODIFIER_DECLARED_MAX_BASIS_POINTS) {
    fail(
      ERROR_REASON.INVALID_CATALOG,
      `declaredEffectBasisPoints: expected integer in [${COMPANY_COST_MODIFIER_DECLARED_MIN_BASIS_POINTS}, ${COMPANY_COST_MODIFIER_DECLARED_MAX_BASIS_POINTS}]`,
    );
  }
  return Math.min(declaredEffectBasisPointsInput, COMPANY_COST_MODIFIER_CAP_BASIS_POINTS);
}

/** Validate and freeze a versioned cost-reduction upgrade catalog. */
export function createCostUpgradeCatalog(input) {
  inspectPlainRecord(input, 'upgradeCatalog', ERROR_REASON.INVALID_CATALOG);
  checkAllowedKeys(input, ['catalogVersion', 'upgrades'], 'upgradeCatalog', ERROR_REASON.INVALID_CATALOG);
  requireFields(input, ['catalogVersion', 'upgrades'], 'upgradeCatalog', ERROR_REASON.INVALID_CATALOG);
  const catalogVersion = readVersion(
    input.catalogVersion,
    'upgradeCatalog.catalogVersion',
    ERROR_REASON.INVALID_CATALOG,
  );
  if (!Array.isArray(input.upgrades) || input.upgrades.length === 0
    || input.upgrades.length > LIMITS.defaultMaxUpgrades) {
    fail(
      ERROR_REASON.INVALID_CATALOG,
      `upgradeCatalog.upgrades: expected 1-${LIMITS.defaultMaxUpgrades} upgrades`,
    );
  }
  const seen = new Set();
  const upgrades = [];
  for (let index = 0; index < input.upgrades.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(input.upgrades, index)) {
      fail(ERROR_REASON.INVALID_CATALOG, `upgradeCatalog.upgrades[${index}]: sparse array`);
    }
    const raw = input.upgrades[index];
    const path = `upgradeCatalog.upgrades[${index}]`;
    inspectPlainRecord(raw, path, ERROR_REASON.INVALID_CATALOG);
    checkAllowedKeys(
      raw,
      [
        'upgradeId',
        'category',
        'costMinorUnits',
        'requiredLevel',
        'declaredEffectBasisPoints',
        'modifierVersion',
      ],
      path,
      ERROR_REASON.INVALID_CATALOG,
    );
    requireFields(
      raw,
      [
        'upgradeId',
        'category',
        'costMinorUnits',
        'requiredLevel',
        'declaredEffectBasisPoints',
        'modifierVersion',
      ],
      path,
      ERROR_REASON.INVALID_CATALOG,
    );
    const upgradeId = readBoundedString(
      raw.upgradeId,
      `${path}.upgradeId`,
      LIMITS.maxVersionCodeUnits,
      ERROR_REASON.INVALID_CATALOG,
    );
    if (seen.has(upgradeId)) {
      fail(ERROR_REASON.INVALID_CATALOG, `${path}.upgradeId: duplicate upgrade id ${upgradeId}`);
    }
    seen.add(upgradeId);
    if (typeof raw.category !== 'string' || !COMPANY_COST_CATEGORY_LIST.includes(raw.category)) {
      fail(ERROR_REASON.INVALID_CATALOG, `${path}.category: expected a closed operating cost category`);
    }
    const costMinorUnits = readMinorPositive(
      raw.costMinorUnits,
      `${path}.costMinorUnits`,
      ERROR_REASON.INVALID_CATALOG,
    );
    const requiredLevel = readPositiveSafeInteger(
      raw.requiredLevel,
      `${path}.requiredLevel`,
      ERROR_REASON.INVALID_CATALOG,
    );
    let declared;
    try {
      declared = resolveEffectiveReductionBasisPoints(raw.declaredEffectBasisPoints);
    } catch (error) {
      if (error instanceof CompanyEvolutionError && error.reason === ERROR_REASON.INVALID_CATALOG) {
        throw error;
      }
      throw error;
    }
    const effectiveBasisPoints = declared;
    const modifierVersion = readVersion(
      raw.modifierVersion,
      `${path}.modifierVersion`,
      ERROR_REASON.INVALID_CATALOG,
    );
    upgrades.push(deepFreeze({
      upgradeId,
      category: raw.category,
      costMinorUnits,
      requiredLevel,
      declaredEffectBasisPoints: raw.declaredEffectBasisPoints,
      effectiveBasisPoints,
      effectCapBasisPoints: COMPANY_COST_MODIFIER_CAP_BASIS_POINTS,
      modifierVersion,
    }));
  }
  return deepFreeze({
    catalogVersion,
    count: upgrades.length,
    upgrades: freezeArray(upgrades),
  });
}

/** Authored provisional V1 cost-reduction upgrade catalog: five upgrades. */
export const DEFAULT_COST_UPGRADE_CATALOG = createCostUpgradeCatalog({
  catalogVersion: COMPANY_COST_UPGRADE_CATALOG_VERSION,
  upgrades: [
    {
      upgradeId: 'upgrade-energy-efficiency',
      category: 'ENERGY',
      costMinorUnits: 800_000,
      requiredLevel: 1,
      declaredEffectBasisPoints: 5_000,
      modifierVersion: 'energy-efficiency-modifier-v1',
    },
    {
      upgradeId: 'upgrade-maintenance-plan',
      category: 'MAINTENANCE',
      costMinorUnits: 1_200_000,
      requiredLevel: 1,
      declaredEffectBasisPoints: 6_000,
      modifierVersion: 'maintenance-plan-modifier-v1',
    },
    {
      upgradeId: 'upgrade-incident-prevention',
      category: 'INCIDENT',
      costMinorUnits: 1_800_000,
      requiredLevel: 2,
      declaredEffectBasisPoints: 7_500,
      modifierVersion: 'incident-prevention-modifier-v1',
    },
    {
      upgradeId: 'upgrade-service-automation',
      category: 'SERVICE',
      costMinorUnits: 2_000_000,
      requiredLevel: 3,
      declaredEffectBasisPoints: 8_000,
      modifierVersion: 'service-automation-modifier-v1',
    },
    {
      upgradeId: 'upgrade-insurance-package',
      category: 'INSURANCE',
      costMinorUnits: 2_500_000,
      requiredLevel: 4,
      declaredEffectBasisPoints: 10_000,
      modifierVersion: 'insurance-package-modifier-v1',
    },
  ],
});

function findOffer(offerCatalog, offerId) {
  for (const offer of offerCatalog.offers) {
    if (offer.offerId === offerId) return offer;
  }
  return null;
}

function findUpgrade(upgradeCatalog, upgradeId) {
  for (const upgrade of upgradeCatalog.upgrades) {
    if (upgrade.upgradeId === upgradeId) return upgrade;
  }
  return null;
}

function normalizeLevelTableOption(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)
    && (hasOwn(raw, 'levels') || hasOwn(raw, 'maxLevel'))) {
    const rebuilt = createCompanyLevelTable({
      levelTableVersion: raw.levelTableVersion,
      thresholdsMinorUnits: raw.thresholdsMinorUnits,
    });
    if (!plainEqual(rebuilt, raw)) {
      fail(ERROR_REASON.INVALID_LEVEL_TABLE, 'levelTable: normalized table does not match thresholds');
    }
    return rebuilt;
  }
  return createCompanyLevelTable(raw);
}

function normalizeOfferCatalogOption(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && hasOwn(raw, 'count')) {
    const offersInput = Array.isArray(raw.offers)
      ? raw.offers.map((offer) => ({
        offerId: offer?.offerId,
        classId: offer?.classId,
        costMinorUnits: offer?.costMinorUnits,
        requiredLevel: offer?.requiredLevel,
      }))
      : raw.offers;
    const rebuilt = createVehicleOfferCatalog({
      catalogVersion: raw.catalogVersion,
      offers: offersInput,
    });
    if (!plainEqual(rebuilt, raw)) {
      fail(ERROR_REASON.INVALID_CATALOG, 'offerCatalog: normalized catalog does not match offers');
    }
    return rebuilt;
  }
  return createVehicleOfferCatalog(raw);
}

function normalizeUpgradeCatalogOption(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && hasOwn(raw, 'count')) {
    const upgradesInput = Array.isArray(raw.upgrades)
      ? raw.upgrades.map((upgrade) => ({
        upgradeId: upgrade?.upgradeId,
        category: upgrade?.category,
        costMinorUnits: upgrade?.costMinorUnits,
        requiredLevel: upgrade?.requiredLevel,
        declaredEffectBasisPoints: upgrade?.declaredEffectBasisPoints,
        modifierVersion: upgrade?.modifierVersion,
      }))
      : raw.upgrades;
    const rebuilt = createCostUpgradeCatalog({
      catalogVersion: raw.catalogVersion,
      upgrades: upgradesInput,
    });
    if (!plainEqual(rebuilt, raw)) {
      fail(ERROR_REASON.INVALID_CATALOG, 'upgradeCatalog: normalized catalog does not match upgrades');
    }
    return rebuilt;
  }
  return createCostUpgradeCatalog(raw);
}

/* -------------------------------------------------------------------------- */
/* Derived modified cost schedules                                             */
/* -------------------------------------------------------------------------- */

const CATEGORY_SCHEDULE_FIELDS = Object.freeze({
  ENERGY: Object.freeze({ rate: 'energyRateMinorUnitsPerKm', model: 'energyCostModelVersion' }),
  MAINTENANCE: Object.freeze({ rate: 'maintenanceRateMinorUnitsPerKm', model: 'maintenanceCostModelVersion' }),
  INCIDENT: Object.freeze({ rate: 'incidentRateMinorUnitsPerIncident', model: 'incidentCostModelVersion' }),
  SERVICE: Object.freeze({ rate: 'serviceRateMinorUnitsPerRide', model: 'serviceCostModelVersion' }),
  INSURANCE: Object.freeze({ rate: 'insuranceMonthlyMinorUnits', model: 'insuranceCostModelVersion' }),
  SALARIES: Object.freeze({ rate: 'salariesMonthlyMinorUnits', model: 'salariesCostModelVersion' }),
  LICENSES: Object.freeze({ rate: 'licensesMonthlyMinorUnits', model: 'licensesCostModelVersion' }),
});

function normalizeModifierLike(raw, path) {
  inspectPlainRecord(raw, path);
  const category = raw.category;
  if (typeof category !== 'string' || !COMPANY_COST_CATEGORY_LIST.includes(category)) {
    fail(ERROR_REASON.INVALID_SCHEDULE, `${path}.category: expected a closed operating cost category`);
  }
  const effectiveBasisPoints = raw.effectiveBasisPoints;
  if (typeof effectiveBasisPoints !== 'number' || !Number.isSafeInteger(effectiveBasisPoints)
    || effectiveBasisPoints < 0
    || effectiveBasisPoints > COMPANY_COST_MODIFIER_CAP_BASIS_POINTS) {
    fail(
      ERROR_REASON.INVALID_SCHEDULE,
      `${path}.effectiveBasisPoints: expected integer in [0, ${COMPANY_COST_MODIFIER_CAP_BASIS_POINTS}]`,
    );
  }
  const labelSource = raw.modifierVersion ?? raw.upgradeId ?? raw.modifierEntryId ?? `bp-${effectiveBasisPoints}`;
  const label = readVersion(labelSource, `${path}.modifierVersion`, ERROR_REASON.INVALID_SCHEDULE);
  return {
    category,
    effectiveBasisPoints,
    label,
    modifierEntryId: typeof raw.modifierEntryId === 'string' ? raw.modifierEntryId : null,
  };
}

function derivedScheduleVersionFor(baseVersion, normalizedModifiers) {
  const summary = normalizedModifiers
    .map((item) => `${item.category}:${item.effectiveBasisPoints}:${item.label}`)
    .sort()
    .join('|');
  const hash = fnv1a64Hex(`${baseVersion}|${summary}`);
  const prefix = baseVersion.length > 96 ? baseVersion.slice(0, 96) : baseVersion;
  return `${prefix}+mod-${hash}`;
}

/**
 * Pure derivation of a versioned cost schedule: base schedule plus per-category
 * modifier basis points, capped at 5,000 bp aggregate actual reduction and
 * rounded HALF_UP into integer rates. Historical entries keep their own
 * schedule/model versions; new schedule applies only to future cost lines.
 */
export function deriveModifiedCostSchedule(baseScheduleInput, modifiersInput = []) {
  let base;
  try {
    base = createCompanyCostSchedule(baseScheduleInput);
  } catch (error) {
    if (error instanceof CompanyEvolutionError) {
      fail(ERROR_REASON.INVALID_SCHEDULE, `baseSchedule: ${error.message}`);
    }
    throw error;
  }
  if (!Array.isArray(modifiersInput)) {
    fail(ERROR_REASON.INVALID_SCHEDULE, 'modifiers: expected an array');
  }
  const normalized = [];
  for (let index = 0; index < modifiersInput.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(modifiersInput, index)) {
      fail(ERROR_REASON.INVALID_SCHEDULE, `modifiers[${index}]: sparse array`);
    }
    normalized.push(normalizeModifierLike(modifiersInput[index], `modifiers[${index}]`));
  }
  normalized.sort((left, right) => {
    if (left.category !== right.category) return left.category < right.category ? -1 : 1;
    return left.label < right.label ? -1 : left.label > right.label ? 1 : 0;
  });
  if (normalized.length === 0) return deepFreeze(base);
  const byCategory = new Map();
  for (const item of normalized) {
    const list = byCategory.get(item.category) ?? [];
    list.push(item);
    byCategory.set(item.category, list);
  }
  const out = { ...base };
  for (const category of COMPANY_COST_CATEGORY_LIST) {
    const list = byCategory.get(category);
    if (!list || list.length === 0) continue;
    let reduction = 0;
    for (const item of list) reduction += item.effectiveBasisPoints;
    const appliedReduction = Math.min(reduction, COMPANY_COST_MODIFIER_CAP_BASIS_POINTS);
    if (appliedReduction <= 0) continue;
    const fields = CATEGORY_SCHEDULE_FIELDS[category];
    const baseRate = base[fields.rate];
    const modified = roundRatioHalfUp(
      BigInt(baseRate) * BigInt(10_000 - appliedReduction),
      10_000n,
    );
    if (modified < 0n || modified > BigInt(MAX_MINOR) || modified > BigInt(MAX_SAFE)) {
      fail(ERROR_REASON.INVALID_SCHEDULE, `derived ${category} rate exceeds safe integer bounds`);
    }
    out[fields.rate] = Number(modified);
    const labels = list.map((item) => item.label).sort();
    let model = `${base[fields.model]}+${labels.join('+')}`;
    if (model.length > LIMITS.maxVersionCodeUnits) {
      model = `${base[fields.model].slice(0, 96)}+${fnv1a64Hex(model).slice(0, 16)}`;
    }
    out[fields.model] = model;
  }
  out.costScheduleVersion = derivedScheduleVersionFor(base.costScheduleVersion, normalized);
  try {
    return deepFreeze(createCompanyCostSchedule(out));
  } catch (error) {
    if (error instanceof CompanyEvolutionError) {
      fail(ERROR_REASON.INVALID_SCHEDULE, `derived schedule: ${error.message}`);
    }
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* Identity helpers                                                            */
/* -------------------------------------------------------------------------- */

export function vehiclePurchaseInvestmentIdFor(offerIdInput) {
  const offerId = readBoundedString(offerIdInput, 'offerId', LIMITS.maxVersionCodeUnits);
  return `company-vehicle-purchase:${offerId}`;
}

export function costUpgradeInvestmentIdFor(upgradeIdInput) {
  const upgradeId = readBoundedString(upgradeIdInput, 'upgradeId', LIMITS.maxVersionCodeUnits);
  return `company-cost-upgrade:${upgradeId}`;
}

export function costModifierEntryIdFor(upgradeIdInput) {
  const upgradeId = readBoundedString(upgradeIdInput, 'upgradeId', LIMITS.maxVersionCodeUnits);
  return `company-cost-modifier:${upgradeId}`;
}

export function journalEntryIdFor(sequenceInput) {
  const sequence = readPositiveSafeInteger(sequenceInput, 'sequence');
  return `company-evolution-journal:${sequence}`;
}

/* -------------------------------------------------------------------------- */
/* Fleet port adapters                                                        */
/* -------------------------------------------------------------------------- */

function freezePortOutcome(value) {
  return deepFreeze(value);
}

function mapFleetReason(reason, fallback) {
  if (reason === 'FLEET_CAPACITY' || reason === 'TAXI_CAPACITY' || reason === 'TOTAL_CAPACITY') {
    return REFUSAL.FLEET_CAPACITY;
  }
  if (reason === 'FLEET_UNAVAILABLE' || reason === 'NO_FREE_SPAWN' || reason === 'ROUTE_UNAVAILABLE') {
    return REFUSAL.FLEET_UNAVAILABLE;
  }
  if (reason === 'FLEET_REFUSED') return REFUSAL.FLEET_REFUSED;
  return fallback;
}

function normalizeActorRecord(rawActor, expectedVehicleId) {
  if (rawActor === null || typeof rawActor !== 'object' || Array.isArray(rawActor)) return null;
  const actor = rawActor.actor ?? rawActor;
  if (actor === null || typeof actor !== 'object' || Array.isArray(actor)) return null;
  const vehicleId = actor.vehicleId ?? expectedVehicleId;
  if (vehicleId !== expectedVehicleId) return null;
  const laneId = actor.laneId;
  if (typeof laneId !== 'string' || laneId.length === 0) return null;
  const route = actor.route;
  const path = Array.isArray(actor.routePath)
    ? actor.routePath
    : (route && Array.isArray(route.path) ? route.path : null);
  if (!path || path.length === 0) return null;
  const normalizedPath = [];
  for (const lane of path) {
    if (typeof lane !== 'string' || lane.length === 0) return null;
    normalizedPath.push(lane);
  }
  if (normalizedPath[0] !== laneId || !normalizedPath.includes(laneId)) return null;
  let routeAccess = actor.routeAccess ?? (route && typeof route.access === 'string' ? route.access : null);
  if (routeAccess !== null && typeof routeAccess !== 'string') return null;
  let incarnation = actor.incarnation ?? null;
  if (incarnation !== null && (typeof incarnation !== 'number' || !Number.isSafeInteger(incarnation) || incarnation < 0)) {
    incarnation = null;
  }
  return freezePortOutcome({
    vehicleId,
    laneId,
    routePath: freezeArray(normalizedPath),
    routeAccess,
    incarnation,
  });
}

function normalizeVehicleRecord(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { vehicleId, slot, classId, driverKind } = raw;
  if (typeof vehicleId !== 'string' || vehicleId.length === 0 || vehicleId.length > LIMITS.maxCodeUnits) return null;
  if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < 1 || slot > FLEET_LIMITS.slotMaximum) return null;
  if (typeof classId !== 'string' || !FLEET_CLASS_IDS.includes(classId)) return null;
  if (driverKind !== 'TAXI') return null;
  return freezePortOutcome({ vehicleId, slot, classId, driverKind });
}

/**
 * Compose a real fleet registry with an injected actor spawn/route port. The
 * adapter adds the taxi to the same registry (preserving the returned slot),
 * asks the actor port to create the real actor and real lane route, and rolls
 * the registry entry back if actor creation fails.
 */
export function createFleetRegistryEvolutionPort(optionsInput = {}) {
  const options = optionsInput === undefined ? {} : optionsInput;
  inspectPlainRecord(options, 'fleetPortOptions', ERROR_REASON.INVALID_OPTIONS);
  checkAllowedKeys(options, ['registry', 'actorPort'], 'fleetPortOptions', ERROR_REASON.INVALID_OPTIONS);
  const { registry, actorPort } = options;
  if (!registry || typeof registry !== 'object'
    || typeof registry.counts !== 'function'
    || typeof registry.get !== 'function'
    || typeof registry.list !== 'function'
    || typeof registry.addVehicle !== 'function'
    || typeof registry.removeVehicle !== 'function') {
    fail(ERROR_REASON.INVALID_OPTIONS, 'fleetPortOptions.registry: expected a fleet registry');
  }
  if (!actorPort || typeof actorPort !== 'object'
    || typeof actorPort.spawnActorForVehicle !== 'function'
    || typeof actorPort.removeActorForVehicle !== 'function') {
    fail(ERROR_REASON.INVALID_OPTIONS, 'fleetPortOptions.actorPort: expected actor spawn/route port');
  }
  return freezePortOutcome({
    counts: () => registry.counts(),
    list: () => registry.list(),
    get: (vehicleId) => registry.get(vehicleId) ?? null,
    getActor: (vehicleId) => (
      typeof actorPort.getActor === 'function' ? (actorPort.getActor(vehicleId) ?? null) : null
    ),
    spawnTaxi({ classId, tick, offerId }) {
      let vehicle;
      try {
        vehicle = registry.addVehicle('TAXI', classId, { tick });
      } catch (error) {
        return freezePortOutcome({
          ok: false,
          reason: mapFleetReason(error?.reason, REFUSAL.FLEET_REFUSED),
          detail: typeof error?.message === 'string' ? error.message : null,
        });
      }
      let actorResult;
      try {
        actorResult = actorPort.spawnActorForVehicle({ vehicle, tick, offerId });
      } catch (error) {
        try { registry.removeVehicle(vehicle.vehicleId); } catch { /* rollback best effort */ }
        return freezePortOutcome({
          ok: false,
          reason: mapFleetReason(error?.reason, REFUSAL.FLEET_REFUSED),
          detail: typeof error?.message === 'string' ? error.message : null,
        });
      }
      if (!actorResult || actorResult.ok !== true) {
        try { registry.removeVehicle(vehicle.vehicleId); } catch { /* rollback best effort */ }
        return freezePortOutcome({
          ok: false,
          reason: mapFleetReason(actorResult?.reason, REFUSAL.FLEET_REFUSED),
          detail: typeof actorResult?.detail === 'string' ? actorResult.detail : null,
        });
      }
      const normalizedVehicle = normalizeVehicleRecord(vehicle);
      const actor = normalizeActorRecord(actorResult.actor ?? actorResult, vehicle.vehicleId);
      if (normalizedVehicle === null || actor === null) {
        try { actorPort.removeActorForVehicle(vehicle.vehicleId, { tick }); } catch { /* rollback best effort */ }
        try { registry.removeVehicle(vehicle.vehicleId); } catch { /* rollback best effort */ }
        return freezePortOutcome({
          ok: false,
          reason: REFUSAL.FLEET_REFUSED,
          detail: 'actor port returned an invalid vehicle or lane route',
        });
      }
      return freezePortOutcome({
        ok: true,
        vehicle: normalizedVehicle,
        actor,
      });
    },
    removeTaxi(vehicleId, removeOptions = {}) {
      const tick = removeOptions && typeof removeOptions.tick === 'number' ? removeOptions.tick : 0;
      let actorResult = freezePortOutcome({ ok: true });
      try {
        const raw = actorPort.removeActorForVehicle(vehicleId, { tick });
        if (raw && raw.ok === false) actorResult = raw;
      } catch (error) {
        actorResult = { ok: false, detail: typeof error?.message === 'string' ? error.message : null };
      }
      let removed = false;
      try {
        removed = registry.removeVehicle(vehicleId);
      } catch {
        removed = false;
      }
      return freezePortOutcome({
        ok: actorResult.ok !== false && removed,
        actorRemoved: actorResult.ok !== false,
        registryRemoved: removed,
      });
    },
  });
}

/**
 * Adapter over the authoritative live fleet actors (`createFleetActors`), using
 * its real atomic `spawnActor`/`removeActor` composition over the same registry.
 */
export function createFleetActorsEvolutionPort(fleetActors) {
  if (!fleetActors || typeof fleetActors !== 'object'
    || typeof fleetActors.spawnActor !== 'function'
    || typeof fleetActors.removeActor !== 'function'
    || typeof fleetActors.counts !== 'function'
    || typeof fleetActors.get !== 'function'
    || !fleetActors.registry) {
    fail(ERROR_REASON.INVALID_OPTIONS, 'createFleetActorsEvolutionPort: expected live fleet actors');
  }
  const registry = fleetActors.registry;
  return freezePortOutcome({
    counts: () => fleetActors.counts(),
    list: () => (typeof registry.list === 'function' ? registry.list() : EMPTY),
    get: (vehicleId) => (typeof registry.get === 'function' ? (registry.get(vehicleId) ?? null) : null),
    getActor: (vehicleId) => fleetActors.get(vehicleId) ?? null,
    spawnTaxi({ classId, tick }) {
      let spawned;
      try {
        spawned = fleetActors.spawnActor({ driverKind: 'TAXI', classId, tick });
      } catch (error) {
        return freezePortOutcome({
          ok: false,
          reason: mapFleetReason(error?.reason, REFUSAL.FLEET_REFUSED),
          detail: typeof error?.message === 'string' ? error.message : null,
        });
      }
      if (!spawned || spawned.ok !== true) {
        return freezePortOutcome({
          ok: false,
          reason: mapFleetReason(spawned?.reason, REFUSAL.FLEET_REFUSED),
          detail: typeof spawned?.reason === 'string' ? spawned.reason : null,
        });
      }
      const vehicle = typeof registry.get === 'function' ? registry.get(spawned.vehicleId) : null;
      const normalizedVehicle = normalizeVehicleRecord(vehicle);
      const snapshot = spawned.snapshot ?? fleetActors.get(spawned.vehicleId) ?? null;
      const actor = snapshot === null ? null : normalizeActorRecord(snapshot, spawned.vehicleId);
      if (normalizedVehicle === null || actor === null) {
        try { fleetActors.removeActor(spawned.vehicleId, { tick }); } catch { /* rollback best effort */ }
        return freezePortOutcome({
          ok: false,
          reason: REFUSAL.FLEET_REFUSED,
          detail: 'spawned actor is missing a real lane route',
        });
      }
      return freezePortOutcome({ ok: true, vehicle: normalizedVehicle, actor });
    },
    removeTaxi(vehicleId, removeOptions = {}) {
      const tick = removeOptions && typeof removeOptions.tick === 'number' ? removeOptions.tick : 0;
      let raw;
      try {
        raw = fleetActors.removeActor(vehicleId, { tick });
      } catch (error) {
        return freezePortOutcome({
          ok: false,
          detail: typeof error?.message === 'string' ? error.message : null,
        });
      }
      if (raw && raw.ok === true) {
        return freezePortOutcome({ ok: true, actorRemoved: true, registryRemoved: true });
      }
      return freezePortOutcome({
        ok: false,
        actorRemoved: false,
        registryRemoved: false,
        detail: typeof raw?.reason === 'string' ? raw.reason : null,
      });
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Company evolution factory                                                   */
/* -------------------------------------------------------------------------- */

const OPTION_KEYS = Object.freeze([
  'finance',
  'fleet',
  'levelTable',
  'offerCatalog',
  'upgradeCatalog',
  'clockConfig',
  'epochStartTick',
  'epochIndex',
  'tick',
  'initialFleetAcquisitionBasisMinorUnits',
  'maxJournalEntries',
  'maxModifierEntries',
  'baseCostScheduleVersion',
]);
const OPTION_KEY_SET = new Set(OPTION_KEYS);

const FINANCE_METHODS = Object.freeze([
  'totals',
  'tick',
  'activeCostScheduleVersion',
  'schedule',
  'registerCostSchedule',
  'setActiveCostSchedule',
  'recordInvestment',
  'getInvestment',
  'investments',
]);

const PURCHASE_INPUT_KEYS = Object.freeze(['offerId', 'tick']);
const PURCHASE_INPUT_KEY_SET = new Set(PURCHASE_INPUT_KEYS);
const UPGRADE_INPUT_KEYS = Object.freeze(['upgradeId', 'tick']);
const UPGRADE_INPUT_KEY_SET = new Set(UPGRADE_INPUT_KEYS);
const SYNC_INPUT_KEYS = Object.freeze(['tick']);
const SYNC_INPUT_KEY_SET = new Set(SYNC_INPUT_KEYS);
const RESET_INPUT_KEYS = Object.freeze(['tick', 'preserveStats']);
const RESET_INPUT_KEY_SET = new Set(RESET_INPUT_KEYS);

const INVESTMENT_RECORD_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'kind',
  'investmentId',
  'idempotencyKey',
  'tick',
  'currency',
  'currencyMinorUnitsPerMajor',
  'amountMinorUnits',
  'investmentModelVersion',
  'investmentKind',
  'referenceId',
  'monthPeriodId',
]);
const INVESTMENT_RECORD_KEY_SET = new Set(INVESTMENT_RECORD_KEYS);

const PURCHASE_RECORD_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'kind',
  'purchaseId',
  'sequence',
  'offerId',
  'offerCatalogVersion',
  'classId',
  'requiredLevel',
  'costMinorUnits',
  'tick',
  'monthPeriodId',
  'investmentId',
  'investment',
  'vehicleId',
  'slot',
  'driverKind',
  'acquisitionValueMinorUnits',
  'remainingAcquisitionValueMinorUnits',
  'actor',
  'companyLevelBefore',
  'companyLevelAfter',
]);
const UPGRADE_RECORD_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'kind',
  'upgradeId',
  'upgradeCatalogVersion',
  'category',
  'requiredLevel',
  'costMinorUnits',
  'tick',
  'monthPeriodId',
  'sequence',
  'investmentId',
  'investment',
  'modifierEntryId',
  'declaredEffectBasisPoints',
  'effectiveBasisPoints',
  'effectiveFromTick',
  'effectiveFromMonthPeriodId',
  'effectiveFromMonthIndex',
  'modifierVersion',
  'companyLevelBefore',
  'companyLevelAfter',
]);
const MODIFIER_ENTRY_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'tickHz',
  'kind',
  'modifierEntryId',
  'upgradeId',
  'upgradeCatalogVersion',
  'category',
  'modifierVersion',
  'declaredEffectBasisPoints',
  'effectiveBasisPoints',
  'effectCapBasisPoints',
  'currency',
  'currencyMinorUnitsPerMajor',
  'tick',
  'effectiveFromTick',
  'effectiveFromMonthPeriodId',
  'effectiveFromMonthIndex',
  'baseCostScheduleVersion',
  'investmentId',
]);
const JOURNAL_ENTRY_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'kind',
  'journalEntryId',
  'sequence',
  'entryKind',
  'investmentId',
  'investmentKind',
  'referenceId',
  'amountMinorUnits',
  'tick',
  'monthPeriodId',
  'targetId',
  'vehicleId',
  'slot',
  'modifierEntryId',
  'currency',
  'currencyMinorUnitsPerMajor',
]);
const ACTOR_RECORD_KEYS = Object.freeze([
  'vehicleId',
  'laneId',
  'routePath',
  'routeAccess',
  'incarnation',
]);
const APPLIED_SCHEDULE_KEYS = Object.freeze([
  'baseCostScheduleVersion',
  'derivedScheduleVersion',
  'appliedModifierIds',
  'scheduleSyncTick',
]);
const FINANCE_STATE_KEYS = Object.freeze([
  'tick',
  'cashMinorUnits',
  'investmentsMinorUnits',
  'investmentWrites',
  'profitMinorUnits',
  'activeCostScheduleVersion',
  'investmentIds',
]);
const SNAPSHOT_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'tickHz',
  'currency',
  'currencyMinorUnitsPerMajor',
  'kind',
  'tick',
  'calendar',
  'levelTable',
  'offerCatalog',
  'upgradeCatalog',
  'initialFleetAcquisitionBasisMinorUnits',
  'limits',
  'profitHighWaterMinorUnits',
  'companyLevel',
  'purchases',
  'upgrades',
  'modifiers',
  'investmentJournal',
  'appliedSchedule',
  'financeState',
  'fleetValue',
  'counters',
  'lastRefusal',
  'historyScans',
  'xpWrites',
  'profileWrites',
  'economyWrites',
  'profileStoreWrites',
  'revenueLedgerWrites',
  'sideEffects',
]);
const SNAPSHOT_KEY_SET = new Set(SNAPSHOT_KEYS);

function createCounters() {
  const out = {};
  for (const key of COMPANY_EVOLUTION_COUNTER_KEYS) out[key] = 0;
  out.refusalsByReason = {};
  for (const reason of Object.values(REFUSAL)) out.refusalsByReason[reason] = 0;
  return out;
}

function cloneCounters(source) {
  const out = {};
  for (const key of COMPANY_EVOLUTION_COUNTER_KEYS) out[key] = source[key];
  out.refusalsByReason = { ...source.refusalsByReason };
  return out;
}

function withModifierStatus(entry, tick) {
  const active = tick >= entry.effectiveFromTick;
  return deepFreeze({
    ...entry,
    status: active ? 'ACTIVE' : 'PENDING',
    pending: !active,
    active,
  });
}

/**
 * Create a pure deterministic company evolution instance over injected
 * company finance and fleet/actor ports.
 */
export function createCompanyEvolution(optionsInput = {}) {
  const options = optionsInput === undefined ? {} : optionsInput;
  inspectPlainRecord(options, 'options', ERROR_REASON.INVALID_OPTIONS);
  checkAllowedKeys(options, OPTION_KEY_SET, 'options', ERROR_REASON.INVALID_OPTIONS);
  const hasOption = (key) => hasOwn(options, key);

  const finance = options.finance;
  if (!finance || typeof finance !== 'object') {
    fail(ERROR_REASON.INVALID_OPTIONS, 'options.finance: expected a company finance ledger port');
  }
  for (const method of FINANCE_METHODS) {
    if (typeof finance[method] !== 'function') {
      fail(ERROR_REASON.INVALID_OPTIONS, `options.finance.${method}: expected a function`);
    }
  }
  let fleet = options.fleet === undefined ? null : options.fleet;

  let levelTable;
  if (hasOption('levelTable')) {
    levelTable = normalizeLevelTableOption(options.levelTable);
  } else {
    levelTable = DEFAULT_COMPANY_LEVEL_TABLE;
  }
  const offerCatalog = hasOption('offerCatalog')
    ? normalizeOfferCatalogOption(options.offerCatalog)
    : DEFAULT_VEHICLE_OFFER_CATALOG;
  const upgradeCatalog = hasOption('upgradeCatalog')
    ? normalizeUpgradeCatalogOption(options.upgradeCatalog)
    : DEFAULT_COST_UPGRADE_CATALOG;

  let initialConfig;
  if (hasOption('clockConfig')) {
    try {
      initialConfig = createEconomyClockConfig(options.clockConfig);
    } catch (error) {
      fail(ERROR_REASON.INVALID_OPTIONS, `options.clockConfig: ${error.message}`);
    }
  } else {
    initialConfig = DEFAULT_ECONOMY_CLOCK_CONFIG;
  }
  const initialEpochStartTick = hasOption('epochStartTick')
    ? readNonNegativeSafeInteger(options.epochStartTick, 'options.epochStartTick')
    : COMPANY_EVOLUTION_DEFAULTS.epochStartTick;
  const initialEpochIndex = hasOption('epochIndex')
    ? readNonNegativeSafeInteger(options.epochIndex, 'options.epochIndex')
    : COMPANY_EVOLUTION_DEFAULTS.epochIndex;

  let financeTick;
  let financeTotalsInitial;
  try {
    financeTick = readNonNegativeSafeInteger(finance.tick(), 'finance.tick()');
    financeTotalsInitial = finance.totals();
  } catch (error) {
    if (error instanceof CompanyEvolutionError) throw error;
    fail(ERROR_REASON.INVALID_OPTIONS, `options.finance: ${error.message}`);
  }
  const initialTick = hasOption('tick')
    ? readNonNegativeSafeInteger(options.tick, 'options.tick')
    : Math.max(initialEpochStartTick, financeTick);
  if (initialTick < initialEpochStartTick) {
    fail(ERROR_REASON.INVALID_INPUT, 'options.tick: precedes epochStartTick');
  }
  if (initialTick < financeTick) {
    fail(ERROR_REASON.INVALID_INPUT, 'options.tick: precedes company finance tick');
  }
  const initialHighWater = Math.max(
    0,
    typeof financeTotalsInitial.profitMinorUnits === 'number'
      && Number.isSafeInteger(financeTotalsInitial.profitMinorUnits)
      ? financeTotalsInitial.profitMinorUnits
      : 0,
  );
  if (initialHighWater > MAX_MINOR) {
    fail(ERROR_REASON.INVALID_OPTIONS, 'finance profit exceeds minor-unit bounds');
  }

  const initialFleetBasis = hasOption('initialFleetAcquisitionBasisMinorUnits')
    && options.initialFleetAcquisitionBasisMinorUnits !== null
    ? readMinorNonNegative(
      options.initialFleetAcquisitionBasisMinorUnits,
      'options.initialFleetAcquisitionBasisMinorUnits',
    )
    : null;
  const maxJournalEntries = hasOption('maxJournalEntries')
    ? readPositiveSafeInteger(options.maxJournalEntries, 'options.maxJournalEntries')
    : COMPANY_EVOLUTION_DEFAULTS.maxJournalEntries;
  if (maxJournalEntries > LIMITS.hardMaxJournalEntries) {
    fail(ERROR_REASON.INVALID_OPTIONS, `options.maxJournalEntries: maximum is ${LIMITS.hardMaxJournalEntries}`);
  }
  const maxModifierEntries = hasOption('maxModifierEntries')
    ? readPositiveSafeInteger(options.maxModifierEntries, 'options.maxModifierEntries')
    : COMPANY_EVOLUTION_DEFAULTS.maxModifierEntries;
  if (maxModifierEntries > LIMITS.hardMaxModifierEntries) {
    fail(ERROR_REASON.INVALID_OPTIONS, `options.maxModifierEntries: maximum is ${LIMITS.hardMaxModifierEntries}`);
  }
  const baseCostScheduleVersion = hasOption('baseCostScheduleVersion')
    ? readVersion(options.baseCostScheduleVersion, 'options.baseCostScheduleVersion')
    : COMPANY_EVOLUTION_DEFAULTS.baseCostScheduleVersion;
  let baseSchedule;
  try {
    baseSchedule = createCompanyCostSchedule(finance.schedule(baseCostScheduleVersion));
  } catch (error) {
    fail(ERROR_REASON.INVALID_OPTIONS, `base cost schedule ${baseCostScheduleVersion} unavailable: ${error.message}`);
  }

  let clockConfig = initialConfig;
  let epochStartTick = initialEpochStartTick;
  let epochIndex = initialEpochIndex;
  let tickVar = initialTick;
  let profitHighWaterMinorUnits = initialHighWater;
  let disposed = false;
  let counters = createCounters();
  let lastRefusal = null;
  let journalSequence = 0;

  let purchaseById = new Map();
  let purchaseOrder = [];
  let upgradeById = new Map();
  let upgradeOrder = [];
  let modifierById = new Map();
  let modifierOrder = [];
  let journalEntries = [];
  let appliedSchedule = {
    baseCostScheduleVersion,
    derivedScheduleVersion: null,
    appliedModifierIds: [],
    scheduleSyncTick: initialTick,
  };

  function assertLive() {
    if (disposed) fail(ERROR_REASON.DISPOSED, 'Company evolution disposed');
  }

  function ownershipFields() {
    return {
      historyScans: 0,
      xpWrites: 0,
      profileWrites: 0,
      economyWrites: 0,
      revenueLedgerWrites: 0,
      profileStoreWrites: 0,
      sideEffects: COMPANY_EVOLUTION_SIDE_EFFECTS,
    };
  }

  function baseFields(kind) {
    return {
      version: COMPANY_EVOLUTION_VERSION,
      schemaVersion: COMPANY_EVOLUTION_SCHEMA_VERSION,
      units: COMPANY_EVOLUTION_UNITS,
      tickHz: COMPANY_EVOLUTION_TICK_HZ,
      kind,
    };
  }

  function calendarOptions() {
    return { config: clockConfig, epochStartTick, epochIndex };
  }

  function monthPeriodAt(tick) {
    try {
      return economyMonthPeriodAtTick(tick, calendarOptions());
    } catch (error) {
      fail(ERROR_REASON.INVALID_INPUT, `tick: ${error.message}`);
    }
  }

  function nextMonthStartAt(tick) {
    try {
      return economyNextMonthStartTick(tick, calendarOptions());
    } catch (error) {
      fail(ERROR_REASON.INVALID_INPUT, `tick: ${error.message}`);
    }
  }

  function financeTickNow() {
    return readNonNegativeSafeInteger(finance.tick(), 'finance.tick()');
  }

  function financeTotalsNow() {
    const totals = finance.totals();
    if (totals === null || typeof totals !== 'object') {
      fail(ERROR_REASON.FINANCE_MISMATCH, 'finance.totals(): invalid read model');
    }
    return totals;
  }

  function highWaterCandidate(totals) {
    const profit = totals.profitMinorUnits;
    if (typeof profit !== 'number' || !Number.isSafeInteger(profit)) return profitHighWaterMinorUnits;
    if (profit <= 0) return profitHighWaterMinorUnits;
    if (profit > MAX_MINOR) return MAX_MINOR;
    return Math.max(profitHighWaterMinorUnits, profit);
  }

  function currentLevelInfo(totals) {
    const investments = typeof totals?.investmentsMinorUnits === 'number'
      && Number.isSafeInteger(totals.investmentsMinorUnits)
      && totals.investmentsMinorUnits >= 0
      ? totals.investmentsMinorUnits
      : 0;
    return computeCompanyLevel({
      investmentMinorUnits: Math.min(investments, MAX_MINOR),
      profitHighWaterMinorUnits: highWaterCandidate(totals ?? financeTotalsNow()),
    }, levelTable);
  }

  function fleetValueFor(purchases) {
    let ownedAcquisitionValueMinorUnits = 0;
    for (const purchase of purchases) {
      ownedAcquisitionValueMinorUnits += purchase.remainingAcquisitionValueMinorUnits;
    }
    if (initialFleetBasis === null) {
      return deepFreeze({
        state: 'UNAVAILABLE',
        reason: 'INITIAL_FLEET_ACQUISITION_BASIS_OPEN',
        valueMinorUnits: null,
        initialFleetAcquisitionBasisMinorUnits: null,
        ownedAcquisitionValueMinorUnits,
        purchasedVehicleCount: purchases.length,
        depreciationModel: 'NONE',
      });
    }
    return deepFreeze({
      state: 'AVAILABLE',
      reason: null,
      valueMinorUnits: initialFleetBasis + ownedAcquisitionValueMinorUnits,
      initialFleetAcquisitionBasisMinorUnits: initialFleetBasis,
      ownedAcquisitionValueMinorUnits,
      purchasedVehicleCount: purchases.length,
      depreciationModel: 'NONE',
    });
  }

  function recordRefusal(action, reason, fields = {}) {
    if (!REFUSAL_REASON_SET.has(reason)) {
      fail(ERROR_REASON.INVALID_INPUT, `unknown refusal reason ${reason}`);
    }
    if (action === 'VEHICLE_PURCHASE') counters.purchasesRefused += 1;
    else if (action === 'COST_UPGRADE') counters.upgradesRefused += 1;
    counters.refusalsByReason[reason] = (counters.refusalsByReason[reason] ?? 0) + 1;
    lastRefusal = deepFreeze({
      action,
      reason,
      targetId: fields.targetId ?? null,
      tick: fields.tick ?? null,
      detail: fields.detail ?? null,
    });
    return deepFreeze({
      ...baseFields('COMPANY_EVOLUTION_RESULT'),
      ok: false,
      status: 'REFUSED',
      reason,
      action,
      targetId: fields.targetId ?? null,
      tick: fields.tick ?? null,
      detail: fields.detail ?? null,
      unchanged: true,
      ...ownershipFields(),
    });
  }

  function validateOperationInput(input, allowedKeySet, idKey, path) {
    if (input === null || typeof input !== 'object' || Array.isArray(input) || !isPlainObject(input)) {
      return { ok: false, reason: REFUSAL.INVALID_INPUT, targetId: null, tick: null, detail: `${path}: expected a plain object` };
    }
    try {
      inspectPlainRecord(input, path);
      checkAllowedKeys(input, allowedKeySet, path);
      requireFields(input, [idKey, 'tick'], path);
    } catch (error) {
      return {
        ok: false,
        reason: REFUSAL.INVALID_INPUT,
        targetId: typeof input[idKey] === 'string' ? input[idKey] : null,
        tick: typeof input.tick === 'number' ? input.tick : null,
        detail: error.message,
      };
    }
    const rawTick = input.tick;
    if (typeof rawTick !== 'number' || !Number.isSafeInteger(rawTick) || rawTick < 0) {
      return {
        ok: false,
        reason: REFUSAL.INVALID_INPUT,
        targetId: typeof input[idKey] === 'string' ? input[idKey] : null,
        tick: null,
        detail: `${path}.tick: expected a non-negative safe integer`,
      };
    }
    const targetId = input[idKey];
    if (typeof targetId !== 'string' || targetId.length === 0 || targetId.length > LIMITS.maxVersionCodeUnits
      || CONTROL_CHARS.test(targetId)) {
      return {
        ok: false,
        reason: REFUSAL.INVALID_INPUT,
        targetId: null,
        tick: rawTick,
        detail: `${path}.${idKey}: expected a bounded non-empty id`,
      };
    }
    return { ok: true, targetId, tick: rawTick };
  }

  function validateLegacyTick(tick) {
    if (tick < tickVar) {
      return { ok: false, detail: 'tick precedes current company evolution tick' };
    }
    let ft;
    try {
      ft = financeTickNow();
    } catch (error) {
      return { ok: false, detail: `finance tick unavailable: ${error.message}` };
    }
    if (tick < ft) {
      return { ok: false, detail: 'tick precedes company finance tick' };
    }
    return { ok: true };
  }

  function applyDueModifiers(targetTick) {
    const activeEntries = modifierOrder
      .map((id) => modifierById.get(id))
      .filter((entry) => entry && entry.effectiveFromTick <= targetTick);
    const activeIds = activeEntries.map((entry) => entry.modifierEntryId);
    let desiredDerivedVersion = null;
    let desiredSchedule = null;
    if (activeEntries.length > 0) {
      desiredSchedule = deriveModifiedCostSchedule(
        baseSchedule,
        activeEntries.map((entry) => ({
          category: entry.category,
          effectiveBasisPoints: entry.effectiveBasisPoints,
          modifierVersion: entry.modifierVersion,
          modifierEntryId: entry.modifierEntryId,
        })),
      );
      desiredDerivedVersion = desiredSchedule.costScheduleVersion;
    }
    const currentActive = finance.activeCostScheduleVersion();
    const desiredVersion = desiredDerivedVersion ?? baseCostScheduleVersion;
    if (currentActive !== desiredVersion) {
      if (desiredSchedule !== null) {
        finance.registerCostSchedule(desiredSchedule);
      }
      finance.setActiveCostSchedule(desiredVersion);
      counters.scheduleApplications += 1;
    }
    appliedSchedule = {
      baseCostScheduleVersion,
      derivedScheduleVersion: desiredDerivedVersion,
      appliedModifierIds: freezeArray(activeIds),
      scheduleSyncTick: targetTick,
    };
    return appliedSchedule;
  }

  function refreshHighWater(totals) {
    profitHighWaterMinorUnits = highWaterCandidate(totals ?? financeTotalsNow());
    return profitHighWaterMinorUnits;
  }

  function validatePurchaseVehicleVehicle(vehicle, offer) {
    const normalized = normalizeVehicleRecord(vehicle);
    if (normalized === null) return null;
    if (normalized.classId !== offer.classId) return null;
    return normalized;
  }

  function validatePurchaseVehicleActor(rawActor, vehicleId) {
    return normalizeActorRecord(rawActor, vehicleId);
  }

  function makeInvestmentFingerprintOk(investment, expected) {
    if (!investment || typeof investment !== 'object') return false;
    return investment.investmentId === expected.investmentId
      && investment.amountMinorUnits === expected.amountMinorUnits
      && investment.investmentKind === expected.investmentKind
      && investment.referenceId === expected.referenceId
      && investment.tick === expected.tick;
  }

  function rollbackFleetVehicle(vehicleId, tick) {
    if (!fleet || typeof fleet.removeTaxi !== 'function') return false;
    try {
      const result = fleet.removeTaxi(vehicleId, { tick });
      return result && result.ok !== false;
    } catch {
      return false;
    }
  }

  function purchaseOfferInternal(input) {
    if (disposed) fail(ERROR_REASON.DISPOSED, 'Company evolution disposed');
    const action = 'VEHICLE_PURCHASE';
    const parsed = validateOperationInput(input, PURCHASE_INPUT_KEY_SET, 'offerId', 'purchaseOffer');
    if (!parsed.ok) {
      const refusal = recordRefusal(action, parsed.reason, parsed);
      return refusal;
    }
    const { targetId: offerId, tick } = parsed;
    const offer = findOffer(offerCatalog, offerId);
    if (!offer) {
      return recordRefusal(action, REFUSAL.INVALID_OFFER, {
        targetId: offerId,
        tick,
        detail: 'unknown vehicle offer',
      });
    }
    if (purchaseById.has(offerId)) {
      return recordRefusal(action, REFUSAL.ALREADY_OWNED, { targetId: offerId, tick });
    }
    if (typeof offer.requiredLevel !== 'number' || offer.requiredLevel > levelTable.maxLevel) {
      return recordRefusal(action, REFUSAL.INVALID_OFFER, {
        targetId: offerId,
        tick,
        detail: 'offer requires an unavailable company level',
      });
    }
    const tickCheck = validateLegacyTick(tick);
    if (!tickCheck.ok) {
      return recordRefusal(action, REFUSAL.INVALID_INPUT, {
        targetId: offerId,
        tick,
        detail: tickCheck.detail,
      });
    }
    let totals;
    try {
      totals = financeTotalsNow();
    } catch (error) {
      return recordRefusal(action, REFUSAL.LEDGER_REJECTED, {
        targetId: offerId,
        tick,
        detail: error.message,
      });
    }
    const levelBefore = currentLevelInfo(totals).level;
    if (offer.requiredLevel > levelBefore) {
      return recordRefusal(action, REFUSAL.LEVEL_REQUIRED, {
        targetId: offerId,
        tick,
        detail: `requires level ${offer.requiredLevel}, current level ${levelBefore}`,
      });
    }
    const availableCash = typeof totals.cashMinorUnits === 'number' ? totals.cashMinorUnits : -1;
    if (offer.costMinorUnits > availableCash) {
      return recordRefusal(action, REFUSAL.INSUFFICIENT_CASH, {
        targetId: offerId,
        tick,
        detail: `cost ${offer.costMinorUnits} exceeds available cash ${Math.max(0, availableCash)}`,
      });
    }
    if (!fleet || typeof fleet !== 'object'
      || typeof fleet.counts !== 'function'
      || typeof fleet.get !== 'function'
      || typeof fleet.spawnTaxi !== 'function'
      || typeof fleet.removeTaxi !== 'function') {
      return recordRefusal(action, REFUSAL.FLEET_UNAVAILABLE, {
        targetId: offerId,
        tick,
        detail: 'fleet registry/actor port is unavailable',
      });
    }
    let counts;
    try {
      counts = fleet.counts();
    } catch (error) {
      return recordRefusal(action, REFUSAL.FLEET_UNAVAILABLE, {
        targetId: offerId,
        tick,
        detail: error.message,
      });
    }
    if (!counts || typeof counts.taxis !== 'number' || typeof counts.vehicles !== 'number') {
      return recordRefusal(action, REFUSAL.FLEET_UNAVAILABLE, {
        targetId: offerId,
        tick,
        detail: 'fleet counts unavailable',
      });
    }
    if (counts.taxis >= LIMITS.maxTaxis || counts.vehicles >= FLEET_LIMITS.vehicles) {
      return recordRefusal(action, REFUSAL.FLEET_CAPACITY, {
        targetId: offerId,
        tick,
        detail: `fleet taxi capacity ${LIMITS.maxTaxis} reached`,
      });
    }
    let spawnResult;
    try {
      spawnResult = fleet.spawnTaxi({ classId: offer.classId, tick, offerId });
    } catch (error) {
      return recordRefusal(action, mapFleetReason(error?.reason, REFUSAL.FLEET_REFUSED), {
        targetId: offerId,
        tick,
        detail: typeof error?.message === 'string' ? error.message : null,
      });
    }
    if (!spawnResult || spawnResult.ok !== true) {
      const mapped = mapFleetReason(spawnResult?.reason, REFUSAL.FLEET_REFUSED);
      return recordRefusal(action, mapped, {
        targetId: offerId,
        tick,
        detail: typeof spawnResult?.detail === 'string'
          ? spawnResult.detail
          : (typeof spawnResult?.reason === 'string' ? spawnResult.reason : null),
      });
    }
    const vehicle = validatePurchaseVehicleVehicle(spawnResult.vehicle, offer);
    const actor = vehicle === null ? null : validatePurchaseVehicleActor(spawnResult.actor, vehicle.vehicleId);
    if (vehicle === null || actor === null) {
      const vehicleId = spawnResult.vehicle && typeof spawnResult.vehicle.vehicleId === 'string'
        ? spawnResult.vehicle.vehicleId
        : null;
      const rolledBack = vehicleId === null ? false : rollbackFleetVehicle(vehicleId, tick);
      return recordRefusal(action, REFUSAL.FLEET_REFUSED, {
        targetId: offerId,
        tick,
        detail: `actor port returned an invalid real vehicle/route (rollback ${rolledBack ? 'ok' : 'failed'})`,
      });
    }
    for (const existing of purchaseOrder) {
      const record = purchaseById.get(existing);
      if (record && (record.vehicleId === vehicle.vehicleId || record.slot === vehicle.slot)) {
        rollbackFleetVehicle(vehicle.vehicleId, tick);
        return recordRefusal(action, REFUSAL.FLEET_REFUSED, {
          targetId: offerId,
          tick,
          detail: 'fleet returned a duplicate semantic vehicle slot/id',
        });
      }
    }
    const investmentId = vehiclePurchaseInvestmentIdFor(offerId);
    const monthPeriodId = monthPeriodIdFor(monthPeriodAt(tick));
    let investmentResult;
    try {
      investmentResult = finance.recordInvestment({
        investmentId,
        amountMinorUnits: offer.costMinorUnits,
        tick,
        kind: COMPANY_INVESTMENT_KINDS.VEHICLE_PURCHASE,
        referenceId: offerId,
      });
    } catch (error) {
      const rolledBack = rollbackFleetVehicle(vehicle.vehicleId, tick);
      const mapped = error?.reason === 'STALE_TICK' || error?.reason === 'INVALID_TICK'
        ? REFUSAL.INVALID_INPUT
        : REFUSAL.LEDGER_REJECTED;
      return recordRefusal(action, mapped, {
        targetId: offerId,
        tick,
        detail: `${error?.message ?? 'finance rejection'} (rollback ${rolledBack ? 'ok' : 'failed'})`,
      });
    }
    if (!investmentResult || investmentResult.status !== 'APPLIED' || !investmentResult.investment) {
      const rolledBack = rollbackFleetVehicle(vehicle.vehicleId, tick);
      const reason = investmentResult?.reason === 'INSUFFICIENT_CASH'
        ? REFUSAL.INSUFFICIENT_CASH
        : REFUSAL.LEDGER_REJECTED;
      return recordRefusal(action, reason, {
        targetId: offerId,
        tick,
        detail: `company finance rejected vehicle purchase (rollback ${rolledBack ? 'ok' : 'failed'})`,
      });
    }
    const investment = investmentResult.investment;
    if (!makeInvestmentFingerprintOk(investment, {
      investmentId,
      amountMinorUnits: offer.costMinorUnits,
      investmentKind: COMPANY_INVESTMENT_KINDS.VEHICLE_PURCHASE,
      referenceId: offerId,
      tick,
    })) {
      const rolledBack = rollbackFleetVehicle(vehicle.vehicleId, tick);
      return recordRefusal(action, REFUSAL.LEDGER_REJECTED, {
        targetId: offerId,
        tick,
        detail: `company finance returned a mismatched investment (rollback ${rolledBack ? 'ok' : 'failed'})`,
      });
    }
    const highWater = Math.max(profitHighWaterMinorUnits, highWaterCandidate(totals));
    const levelAfter = computeCompanyLevel({
      investmentMinorUnits: Math.min(
        (typeof totals.investmentsMinorUnits === 'number' ? totals.investmentsMinorUnits : 0) + offer.costMinorUnits,
        MAX_MINOR,
      ),
      profitHighWaterMinorUnits: highWater,
    }, levelTable).level;
    journalSequence += 1;
    const journalEntry = deepFreeze({
      version: COMPANY_EVOLUTION_VERSION,
      schemaVersion: COMPANY_EVOLUTION_SCHEMA_VERSION,
      units: COMPANY_EVOLUTION_UNITS,
      kind: 'COMPANY_EVOLUTION_INVESTMENT_JOURNAL_ENTRY',
      journalEntryId: journalEntryIdFor(journalSequence),
      sequence: journalSequence,
      entryKind: COMPANY_INVESTMENT_KINDS.VEHICLE_PURCHASE,
      investmentId: investment.investmentId,
      investmentKind: investment.investmentKind,
      referenceId: investment.referenceId,
      amountMinorUnits: investment.amountMinorUnits,
      tick: investment.tick,
      monthPeriodId: investment.monthPeriodId,
      targetId: offerId,
      vehicleId: vehicle.vehicleId,
      slot: vehicle.slot,
      modifierEntryId: null,
      currency: COMPANY_EVOLUTION_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_EVOLUTION_CURRENCY_MINOR_UNITS_PER_MAJOR,
    });
    const purchase = deepFreeze({
      version: COMPANY_EVOLUTION_VERSION,
      schemaVersion: COMPANY_EVOLUTION_SCHEMA_VERSION,
      units: COMPANY_EVOLUTION_UNITS,
      kind: 'COMPANY_EVOLUTION_VEHICLE_PURCHASE',
      purchaseId: `company-evolution-purchase:${offerId}`,
      sequence: journalSequence,
      offerId,
      offerCatalogVersion: offerCatalog.catalogVersion,
      classId: offer.classId,
      requiredLevel: offer.requiredLevel,
      costMinorUnits: offer.costMinorUnits,
      tick,
      monthPeriodId,
      investmentId: investment.investmentId,
      investment,
      vehicleId: vehicle.vehicleId,
      slot: vehicle.slot,
      driverKind: 'TAXI',
      acquisitionValueMinorUnits: offer.costMinorUnits,
      remainingAcquisitionValueMinorUnits: offer.costMinorUnits,
      actor,
      companyLevelBefore: levelBefore,
      companyLevelAfter: levelAfter,
    });
    purchaseById.set(offerId, purchase);
    purchaseOrder.push(offerId);
    journalEntries.push(journalEntry);
    while (journalEntries.length > maxJournalEntries) {
      journalEntries.shift();
      counters.journalEvictions += 1;
    }
    profitHighWaterMinorUnits = highWater;
    tickVar = tick;
    counters.purchasesAccepted += 1;
    counters.investmentJournalWrites += 1;
    return deepFreeze({
      ...baseFields('COMPANY_EVOLUTION_RESULT'),
      ok: true,
      status: 'PURCHASED',
      reason: null,
      action,
      targetId: offerId,
      tick,
      offer: deepFreeze({ ...offer }),
      purchase,
      journalEntry,
      investment,
      vehicle,
      vehicleId: vehicle.vehicleId,
      classId: offer.classId,
      actor,
      slot: vehicle.slot,
      companyLevelBefore: levelBefore,
      companyLevelAfter: levelAfter,
      ...ownershipFields(),
    });
  }

  function purchaseOffer(input) {
    return purchaseOfferInternal(input);
  }

  function upgradeCatalogValidate(upgrade) {
    if (!upgrade) return null;
    if (!COMPANY_COST_CATEGORY_LIST.includes(upgrade.category)) return null;
    if (upgrade.effectiveBasisPoints !== Math.min(
      upgrade.declaredEffectBasisPoints,
      COMPANY_COST_MODIFIER_CAP_BASIS_POINTS,
    )) return null;
    return upgrade;
  }

  function purchaseUpgrade(input) {
    if (disposed) fail(ERROR_REASON.DISPOSED, 'Company evolution disposed');
    const action = 'COST_UPGRADE';
    const parsed = validateOperationInput(input, UPGRADE_INPUT_KEY_SET, 'upgradeId', 'purchaseUpgrade');
    if (!parsed.ok) return recordRefusal(action, parsed.reason, parsed);
    const { targetId: upgradeId, tick } = parsed;
    const upgrade = upgradeCatalogValidate(findUpgrade(upgradeCatalog, upgradeId));
    if (!upgrade) {
      return recordRefusal(action, REFUSAL.INVALID_OFFER, {
        targetId: upgradeId,
        tick,
        detail: 'unknown cost upgrade',
      });
    }
    if (upgradeById.has(upgradeId)) {
      return recordRefusal(action, REFUSAL.ALREADY_OWNED, { targetId: upgradeId, tick });
    }
    if (upgrade.requiredLevel > levelTable.maxLevel) {
      return recordRefusal(action, REFUSAL.INVALID_OFFER, {
        targetId: upgradeId,
        tick,
        detail: 'upgrade requires an unavailable company level',
      });
    }
    const tickCheck = validateLegacyTick(tick);
    if (!tickCheck.ok) {
      return recordRefusal(action, REFUSAL.INVALID_INPUT, {
        targetId: upgradeId,
        tick,
        detail: tickCheck.detail,
      });
    }
    let totals;
    try {
      totals = financeTotalsNow();
    } catch (error) {
      return recordRefusal(action, REFUSAL.LEDGER_REJECTED, {
        targetId: upgradeId,
        tick,
        detail: error.message,
      });
    }
    const levelBefore = currentLevelInfo(totals).level;
    if (upgrade.requiredLevel > levelBefore) {
      return recordRefusal(action, REFUSAL.LEVEL_REQUIRED, {
        targetId: upgradeId,
        tick,
        detail: `requires level ${upgrade.requiredLevel}, current level ${levelBefore}`,
      });
    }
    const availableCash = typeof totals.cashMinorUnits === 'number' ? totals.cashMinorUnits : -1;
    if (upgrade.costMinorUnits > availableCash) {
      return recordRefusal(action, REFUSAL.INSUFFICIENT_CASH, {
        targetId: upgradeId,
        tick,
        detail: `cost ${upgrade.costMinorUnits} exceeds available cash ${Math.max(0, availableCash)}`,
      });
    }
    let effectiveFromTick;
    let effectivePeriod;
    let currentPeriod;
    try {
      effectiveFromTick = nextMonthStartAt(tick);
      effectivePeriod = monthPeriodAt(effectiveFromTick);
      currentPeriod = monthPeriodAt(tick);
    } catch (error) {
      return recordRefusal(action, REFUSAL.INVALID_INPUT, {
        targetId: upgradeId,
        tick,
        detail: error.message,
      });
    }
    const effectiveFromMonthPeriodId = monthPeriodIdFor(effectivePeriod);
    const investmentId = costUpgradeInvestmentIdFor(upgradeId);
    const modifierEntryId = costModifierEntryIdFor(upgradeId);
    let investmentResult;
    try {
      investmentResult = finance.recordInvestment({
        investmentId,
        amountMinorUnits: upgrade.costMinorUnits,
        tick,
        kind: COMPANY_INVESTMENT_KINDS.COST_UPGRADE,
        referenceId: upgradeId,
      });
    } catch (error) {
      const mapped = error?.reason === 'STALE_TICK' || error?.reason === 'INVALID_TICK'
        ? REFUSAL.INVALID_INPUT
        : REFUSAL.LEDGER_REJECTED;
      return recordRefusal(action, mapped, {
        targetId: upgradeId,
        tick,
        detail: error?.message ?? 'finance rejection',
      });
    }
    if (!investmentResult || investmentResult.status !== 'APPLIED' || !investmentResult.investment) {
      const reason = investmentResult?.reason === 'INSUFFICIENT_CASH'
        ? REFUSAL.INSUFFICIENT_CASH
        : REFUSAL.LEDGER_REJECTED;
      return recordRefusal(action, reason, {
        targetId: upgradeId,
        tick,
        detail: 'company finance rejected cost upgrade',
      });
    }
    const investment = investmentResult.investment;
    if (!makeInvestmentFingerprintOk(investment, {
      investmentId,
      amountMinorUnits: upgrade.costMinorUnits,
      investmentKind: COMPANY_INVESTMENT_KINDS.COST_UPGRADE,
      referenceId: upgradeId,
      tick,
    })) {
      return recordRefusal(action, REFUSAL.LEDGER_REJECTED, {
        targetId: upgradeId,
        tick,
        detail: 'company finance returned a mismatched investment',
      });
    }
    const highWater = Math.max(profitHighWaterMinorUnits, highWaterCandidate(totals));
    const levelAfter = computeCompanyLevel({
      investmentMinorUnits: Math.min(
        (typeof totals.investmentsMinorUnits === 'number' ? totals.investmentsMinorUnits : 0) + upgrade.costMinorUnits,
        MAX_MINOR,
      ),
      profitHighWaterMinorUnits: highWater,
    }, levelTable).level;
    const monthPeriodId = monthPeriodIdFor(currentPeriod);
    journalSequence += 1;
    const journalEntry = deepFreeze({
      version: COMPANY_EVOLUTION_VERSION,
      schemaVersion: COMPANY_EVOLUTION_SCHEMA_VERSION,
      units: COMPANY_EVOLUTION_UNITS,
      kind: 'COMPANY_EVOLUTION_INVESTMENT_JOURNAL_ENTRY',
      journalEntryId: journalEntryIdFor(journalSequence),
      sequence: journalSequence,
      entryKind: COMPANY_INVESTMENT_KINDS.COST_UPGRADE,
      investmentId: investment.investmentId,
      investmentKind: investment.investmentKind,
      referenceId: investment.referenceId,
      amountMinorUnits: investment.amountMinorUnits,
      tick: investment.tick,
      monthPeriodId: investment.monthPeriodId,
      targetId: upgradeId,
      vehicleId: null,
      slot: null,
      modifierEntryId,
      currency: COMPANY_EVOLUTION_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_EVOLUTION_CURRENCY_MINOR_UNITS_PER_MAJOR,
    });
    const modifierEntry = deepFreeze({
      ...baseFields(COMPANY_COST_MODIFIER_ENTRY_KIND),
      modifierEntryId,
      upgradeId,
      upgradeCatalogVersion: upgradeCatalog.catalogVersion,
      category: upgrade.category,
      modifierVersion: upgrade.modifierVersion,
      declaredEffectBasisPoints: upgrade.declaredEffectBasisPoints,
      effectiveBasisPoints: upgrade.effectiveBasisPoints,
      effectCapBasisPoints: COMPANY_COST_MODIFIER_CAP_BASIS_POINTS,
      currency: COMPANY_EVOLUTION_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_EVOLUTION_CURRENCY_MINOR_UNITS_PER_MAJOR,
      tick,
      effectiveFromTick,
      effectiveFromMonthPeriodId,
      effectiveFromMonthIndex: effectivePeriod.periodIndex,
      baseCostScheduleVersion,
      investmentId: investment.investmentId,
    });
    const upgradeRecord = deepFreeze({
      version: COMPANY_EVOLUTION_VERSION,
      schemaVersion: COMPANY_EVOLUTION_SCHEMA_VERSION,
      units: COMPANY_EVOLUTION_UNITS,
      kind: 'COMPANY_EVOLUTION_COST_UPGRADE',
      upgradeId,
      upgradeCatalogVersion: upgradeCatalog.catalogVersion,
      category: upgrade.category,
      requiredLevel: upgrade.requiredLevel,
      costMinorUnits: upgrade.costMinorUnits,
      tick,
      monthPeriodId,
      sequence: journalSequence,
      investmentId: investment.investmentId,
      investment,
      modifierEntryId,
      declaredEffectBasisPoints: upgrade.declaredEffectBasisPoints,
      effectiveBasisPoints: upgrade.effectiveBasisPoints,
      effectiveFromTick,
      effectiveFromMonthPeriodId,
      effectiveFromMonthIndex: effectivePeriod.periodIndex,
      modifierVersion: upgrade.modifierVersion,
      companyLevelBefore: levelBefore,
      companyLevelAfter: levelAfter,
    });
    upgradeById.set(upgradeId, upgradeRecord);
    upgradeOrder.push(upgradeId);
    modifierById.set(modifierEntryId, modifierEntry);
    modifierOrder.push(modifierEntryId);
    journalEntries.push(journalEntry);
    while (journalEntries.length > maxJournalEntries) {
      journalEntries.shift();
      counters.journalEvictions += 1;
    }
    while (modifierOrder.length > maxModifierEntries) {
      const evictedId = modifierOrder.shift();
      modifierById.delete(evictedId);
      counters.modifierEvictions += 1;
    }
    profitHighWaterMinorUnits = highWater;
    tickVar = tick;
    counters.upgradesAccepted += 1;
    counters.investmentJournalWrites += 1;
    counters.modifierEntryWrites += 1;
    const pendingAtTick = withModifierStatus(modifierEntry, tick);
    return deepFreeze({
      ...baseFields('COMPANY_EVOLUTION_RESULT'),
      ok: true,
      status: 'UPGRADED',
      reason: null,
      action,
      targetId: upgradeId,
      tick,
      upgrade: deepFreeze({ ...upgrade }),
      upgradeRecord,
      journalEntry,
      investment,
      modifierEntry: pendingAtTick,
      pending: true,
      effectiveFromTick,
      effectiveFromMonthPeriodId,
      companyLevelBefore: levelBefore,
      companyLevelAfter: levelAfter,
      ...ownershipFields(),
    });
  }

  function companyLevelDetails() {
    assertLive();
    const totals = financeTotalsNow();
    return deepFreeze({
      ...baseFields('COMPANY_EVOLUTION_LEVEL'),
      currency: COMPANY_EVOLUTION_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_EVOLUTION_CURRENCY_MINOR_UNITS_PER_MAJOR,
      tick: tickVar,
      ...currentLevelInfo(totals),
      levelTable: levelTable,
      ...ownershipFields(),
    });
  }

  function companyLevel() {
    assertLive();
    return currentLevelInfo(financeTotalsNow()).level;
  }

  function tick() {
    assertLive();
    return tickVar;
  }

  function sync(optionsInput = {}) {
    assertLive();
    const input = optionsInput === undefined ? {} : optionsInput;
    inspectPlainRecord(input, 'sync options');
    checkAllowedKeys(input, SYNC_INPUT_KEY_SET, 'sync options');
    const ft = financeTickNow();
    let target;
    if (hasOwn(input, 'tick')) {
      target = readNonNegativeSafeInteger(input.tick, 'sync.tick');
      if (target < tickVar) fail(ERROR_REASON.INVALID_INPUT, 'sync.tick: precedes current tick');
      if (target < ft) fail(ERROR_REASON.INVALID_INPUT, 'sync.tick: precedes company finance tick');
    } else {
      target = Math.max(tickVar, ft);
    }
    let totals;
    try {
      totals = financeTotalsNow();
    } catch (error) {
      fail(ERROR_REASON.FINANCE_MISMATCH, `sync: ${error.message}`);
    }
    tickVar = target;
    refreshHighWater(totals);
    applyDueModifiers(target);
    counters.syncs += 1;
    return deepFreeze({
      ...baseFields('COMPANY_EVOLUTION_SYNC_RESULT'),
      tick: tickVar,
      profitHighWaterMinorUnits,
      companyLevel: currentLevelInfo(totals).level,
      appliedSchedule: deepFreeze({ ...appliedSchedule, appliedModifierIds: freezeArray(appliedSchedule.appliedModifierIds) }),
      activeCostScheduleVersion: finance.activeCostScheduleVersion(),
      ...ownershipFields(),
    });
  }

  function advanceTo(tickInput) {
    return sync({ tick: tickInput });
  }

  function setTick(tickInput) {
    return advanceTo(tickInput);
  }

  function recordRideCost(fact) {
    assertLive();
    if (typeof finance.recordRideCost !== 'function') {
      fail(ERROR_REASON.INVALID_INPUT, 'finance port does not support recordRideCost');
    }
    if (isPlainObject(fact)) {
      const rawTick = fact.tick;
      if (typeof rawTick === 'number' && Number.isSafeInteger(rawTick) && rawTick >= 0
        && rawTick >= tickVar && rawTick >= financeTickNow()) {
        sync({ tick: rawTick });
      }
    }
    return finance.recordRideCost(fact);
  }

  function applyFixedCosts(input) {
    assertLive();
    if (typeof finance.applyFixedCosts !== 'function') {
      fail(ERROR_REASON.INVALID_INPUT, 'finance port does not support applyFixedCosts');
    }
    if (isPlainObject(input)) {
      const rawTick = input.tick;
      if (typeof rawTick === 'number' && Number.isSafeInteger(rawTick) && rawTick >= 0
        && rawTick >= tickVar && rawTick >= financeTickNow()) {
        sync({ tick: rawTick });
      }
    }
    return finance.applyFixedCosts(input);
  }

  function queryTickFor(tickInput) {
    if (tickInput === undefined || tickInput === null) return Math.max(tickVar, financeTickNow());
    return readNonNegativeSafeInteger(tickInput, 'tick');
  }

  function costModifiers(tickInput) {
    assertLive();
    const atTick = queryTickFor(tickInput);
    return freezeArray(modifierOrder.map((id) => withModifierStatus(modifierById.get(id), atTick)));
  }

  function pendingCostModifiers(tickInput) {
    assertLive();
    return freezeArray(costModifiers(tickInput).filter((entry) => entry.pending));
  }

  function activeCostModifiers(tickInput) {
    assertLive();
    return freezeArray(costModifiers(tickInput).filter((entry) => entry.active));
  }

  function getPurchase(offerIdInput) {
    assertLive();
    const offerId = readBoundedString(offerIdInput, 'offerId', LIMITS.maxVersionCodeUnits);
    return purchaseById.get(offerId) ?? null;
  }

  function purchases() {
    assertLive();
    return freezeArray(purchaseOrder.map((id) => purchaseById.get(id)).filter(Boolean));
  }

  function getUpgrade(upgradeIdInput) {
    assertLive();
    const upgradeId = readBoundedString(upgradeIdInput, 'upgradeId', LIMITS.maxVersionCodeUnits);
    return upgradeById.get(upgradeId) ?? null;
  }

  function upgrades() {
    assertLive();
    return freezeArray(upgradeOrder.map((id) => upgradeById.get(id)).filter(Boolean));
  }

  function investmentJournal() {
    assertLive();
    return freezeArray(journalEntries);
  }

  function modifiers() {
    assertLive();
    return freezeArray(modifierOrder.map((id) => modifierById.get(id)).filter(Boolean));
  }

  function offers() {
    assertLive();
    const owned = new Set(purchaseById.keys());
    return freezeArray(offerCatalog.offers.map((offer) => deepFreeze({
      ...offer,
      owned: owned.has(offer.offerId),
    })));
  }

  function readModel() {
    assertLive();
    const totals = financeTotalsNow();
    const levelInfo = currentLevelInfo(totals);
    const highWater = highWaterCandidate(totals);
    const ownedPurchaseList = purchaseOrder.map((id) => purchaseById.get(id)).filter(Boolean);
    const ownedUpgradeList = upgradeOrder.map((id) => upgradeById.get(id)).filter(Boolean);
    const atTick = Math.max(tickVar, financeTickNow());
    const mods = modifierOrder.map((id) => withModifierStatus(modifierById.get(id), atTick));
    const ownedOfferSet = new Set(purchaseById.keys());
    const ownedUpgradeSet = new Set(upgradeById.keys());
    return deepFreeze({
      ...baseFields('COMPANY_EVOLUTION_READ_MODEL'),
      tick: atTick,
      currency: COMPANY_EVOLUTION_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_EVOLUTION_CURRENCY_MINOR_UNITS_PER_MAJOR,
      companyLevel: {
        ...levelInfo,
        levelTable,
      },
      financials: {
        cashMinorUnits: totals.cashMinorUnits,
        investmentsMinorUnits: totals.investmentsMinorUnits,
        profitMinorUnits: totals.profitMinorUnits,
        activeCostScheduleVersion: finance.activeCostScheduleVersion(),
      },
      fleetValue: fleetValueFor(ownedPurchaseList),
      offers: offerCatalog.offers.map((offer) => deepFreeze({
        ...offer,
        owned: ownedOfferSet.has(offer.offerId),
        affordable: typeof totals.cashMinorUnits === 'number' && offer.costMinorUnits <= totals.cashMinorUnits,
        levelMet: offer.requiredLevel <= levelInfo.level,
        levelTableVersion: levelTable.levelTableVersion,
      })),
      upgrades: upgradeCatalog.upgrades.map((upgrade) => deepFreeze({
        ...upgrade,
        owned: ownedUpgradeSet.has(upgrade.upgradeId),
        affordable: typeof totals.cashMinorUnits === 'number' && upgrade.costMinorUnits <= totals.cashMinorUnits,
        levelMet: upgrade.requiredLevel <= levelInfo.level,
        levelTableVersion: levelTable.levelTableVersion,
      })),
      purchases: ownedPurchaseList,
      ownedOffers: ownedPurchaseList,
      upgradeRecords: ownedUpgradeList,
      ownedUpgrades: ownedUpgradeList,
      modifiers: mods,
      pendingCostModifiers: mods.filter((entry) => entry.pending),
      activeCostModifiers: mods.filter((entry) => entry.active),
      investmentJournal: freezeArray(journalEntries),
      appliedSchedule: deepFreeze({
        ...appliedSchedule,
        appliedModifierIds: freezeArray(appliedSchedule.appliedModifierIds),
      }),
      activeCostScheduleVersion: finance.activeCostScheduleVersion(),
      baseCostScheduleVersion,
      pendingModifierCount: mods.filter((entry) => entry.pending).length,
      activeModifierCount: mods.filter((entry) => entry.active).length,
      profileVersionsCreated: 0,
      tariffChanges: 0,
      physicsChanges: 0,
      kpiChanges: 0,
      ...ownershipFields(),
    });
  }

  function snapshot() {
    assertLive();
    const financeTick = financeTickNow();
    const totals = financeTotalsNow();
    const snapTick = Math.max(tickVar, financeTick);
    const levelInfo = currentLevelInfo(totals);
    const ownedPurchaseList = purchaseOrder.map((id) => purchaseById.get(id)).filter(Boolean);
    const financeInvestments = finance.investments();
    const financeInvestmentIds = financeInvestments
      .map((item) => item.investmentId)
      .filter((id) => typeof id === 'string');
    return deepFreeze({
      version: COMPANY_EVOLUTION_VERSION,
      schemaVersion: COMPANY_EVOLUTION_SCHEMA_VERSION,
      units: COMPANY_EVOLUTION_UNITS,
      tickHz: COMPANY_EVOLUTION_TICK_HZ,
      currency: COMPANY_EVOLUTION_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_EVOLUTION_CURRENCY_MINOR_UNITS_PER_MAJOR,
      kind: 'COMPANY_EVOLUTION_SNAPSHOT',
      tick: snapTick,
      calendar: {
        clockConfig: clockConfig,
        epochStartTick,
        epochIndex,
        baseCostScheduleVersion,
      },
      levelTable,
      offerCatalog,
      upgradeCatalog,
      initialFleetAcquisitionBasisMinorUnits: initialFleetBasis,
      limits: {
        maxJournalEntries,
        maxModifierEntries,
      },
      profitHighWaterMinorUnits: highWaterCandidate(totals),
      companyLevel: levelInfo,
      purchases: ownedPurchaseList,
      upgrades: upgradeOrder.map((id) => upgradeById.get(id)).filter(Boolean),
      modifiers: modifierOrder.map((id) => modifierById.get(id)).filter(Boolean),
      investmentJournal: freezeArray(journalEntries),
      appliedSchedule: {
        ...appliedSchedule,
        appliedModifierIds: freezeArray(appliedSchedule.appliedModifierIds),
      },
      financeState: {
        tick: financeTick,
        cashMinorUnits: totals.cashMinorUnits,
        investmentsMinorUnits: totals.investmentsMinorUnits,
        investmentWrites: totals.investmentWrites,
        profitMinorUnits: totals.profitMinorUnits,
        activeCostScheduleVersion: finance.activeCostScheduleVersion(),
        investmentIds: freezeArray(financeInvestmentIds),
      },
      fleetValue: fleetValueFor(ownedPurchaseList),
      counters: cloneCounters(counters),
      lastRefusal,
      historyScans: 0,
      xpWrites: 0,
      profileWrites: 0,
      economyWrites: 0,
      revenueLedgerWrites: 0,
      profileStoreWrites: 0,
      sideEffects: COMPANY_EVOLUTION_SIDE_EFFECTS,
    });
  }

  function isFreshForRestore() {
    return purchaseById.size === 0
      && upgradeById.size === 0
      && modifierById.size === 0
      && journalEntries.length === 0
      && journalSequence === 0
      && appliedSchedule.derivedScheduleVersion === null
      && appliedSchedule.appliedModifierIds.length === 0
      && counters.purchasesAccepted === 0
      && counters.upgradesAccepted === 0;
  }

  function snapshotFail(message, reason = ERROR_REASON.SNAPSHOT_INVALID) {
    fail(reason, message);
  }

  function readSnapshotInvestment(raw, path) {
    inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(raw, INVESTMENT_RECORD_KEY_SET, path, ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(raw, INVESTMENT_RECORD_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    if (raw.version !== COMPANY_FINANCE_VERSION
      || raw.schemaVersion !== COMPANY_FINANCE_SCHEMA_VERSION
      || raw.units !== 'SI'
      || raw.kind !== 'COMPANY_INVESTMENT') {
      snapshotFail(`${path}: unsupported company investment record version`);
    }
    const investmentId = readBoundedString(raw.investmentId, `${path}.investmentId`, LIMITS.maxCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    if (raw.idempotencyKey !== `company-investment:${investmentId}`) {
      snapshotFail(`${path}.idempotencyKey: mismatch`);
    }
    const amountMinorUnits = readMinorPositive(raw.amountMinorUnits, `${path}.amountMinorUnits`, ERROR_REASON.SNAPSHOT_INVALID);
    const investmentKind = raw.investmentKind;
    if (investmentKind !== COMPANY_INVESTMENT_KINDS.VEHICLE_PURCHASE
      && investmentKind !== COMPANY_INVESTMENT_KINDS.COST_UPGRADE) {
      snapshotFail(`${path}.investmentKind: invalid kind`);
    }
    const referenceId = readBoundedString(raw.referenceId, `${path}.referenceId`, LIMITS.maxCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    const tickValue = readNonNegativeSafeInteger(raw.tick, `${path}.tick`, ERROR_REASON.SNAPSHOT_INVALID);
    const monthPeriodId = readBoundedString(raw.monthPeriodId, `${path}.monthPeriodId`, 2048, ERROR_REASON.SNAPSHOT_INVALID);
    const investmentModelVersion = readVersion(raw.investmentModelVersion, `${path}.investmentModelVersion`, ERROR_REASON.SNAPSHOT_INVALID);
    if (raw.currency !== COMPANY_EVOLUTION_CURRENCY
      || raw.currencyMinorUnitsPerMajor !== COMPANY_EVOLUTION_CURRENCY_MINOR_UNITS_PER_MAJOR) {
      snapshotFail(`${path}.currency: expected SDA`);
    }
    return deepFreeze({
      version: raw.version,
      schemaVersion: raw.schemaVersion,
      units: raw.units,
      kind: raw.kind,
      investmentId,
      idempotencyKey: raw.idempotencyKey,
      tick: tickValue,
      currency: raw.currency,
      currencyMinorUnitsPerMajor: raw.currencyMinorUnitsPerMajor,
      amountMinorUnits,
      investmentModelVersion,
      investmentKind,
      referenceId,
      monthPeriodId,
    });
  }

  function validateSnapshotModifier(raw, path, ctx) {
    inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(raw, MODIFIER_ENTRY_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(raw, MODIFIER_ENTRY_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    if (raw.version !== COMPANY_EVOLUTION_VERSION
      || raw.schemaVersion !== COMPANY_EVOLUTION_SCHEMA_VERSION
      || raw.units !== COMPANY_EVOLUTION_UNITS
      || raw.tickHz !== COMPANY_EVOLUTION_TICK_HZ
      || raw.kind !== COMPANY_COST_MODIFIER_ENTRY_KIND) {
      snapshotFail(`${path}: unsupported modifier entry version`);
    }
    const modifierEntryId = readBoundedString(raw.modifierEntryId, `${path}.modifierEntryId`, LIMITS.maxCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    const upgradeId = readBoundedString(raw.upgradeId, `${path}.upgradeId`, LIMITS.maxVersionCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    if (modifierEntryId !== costModifierEntryIdFor(upgradeId)) snapshotFail(`${path}.modifierEntryId: mismatch`);
    const upgrade = findUpgrade(ctx.upgradeCatalog, upgradeId);
    if (!upgrade) snapshotFail(`${path}.upgradeId: not in upgrade catalog`);
    const category = raw.category;
    if (category !== upgrade.category) snapshotFail(`${path}.category: mismatches upgrade catalog`);
    const modifierVersion = readVersion(raw.modifierVersion, `${path}.modifierVersion`, ERROR_REASON.SNAPSHOT_INVALID);
    if (modifierVersion !== upgrade.modifierVersion) snapshotFail(`${path}.modifierVersion: mismatches upgrade catalog`);
    if (raw.declaredEffectBasisPoints !== upgrade.declaredEffectBasisPoints
      || raw.effectiveBasisPoints !== upgrade.effectiveBasisPoints
      || raw.effectCapBasisPoints !== COMPANY_COST_MODIFIER_CAP_BASIS_POINTS) {
      snapshotFail(`${path}: modifier basis points mismatch catalog or cap`);
    }
    if (raw.currency !== COMPANY_EVOLUTION_CURRENCY
      || raw.currencyMinorUnitsPerMajor !== COMPANY_EVOLUTION_CURRENCY_MINOR_UNITS_PER_MAJOR) {
      snapshotFail(`${path}.currency: expected SDA`);
    }
    const tickValue = readNonNegativeSafeInteger(raw.tick, `${path}.tick`, ERROR_REASON.SNAPSHOT_INVALID);
    if (tickValue > ctx.tick) snapshotFail(`${path}.tick: after snapshot tick`);
    if (tickValue < ctx.epochStartTick) snapshotFail(`${path}.tick: precedes epochStartTick`);
    let expectedEffectiveTick;
    try {
      expectedEffectiveTick = economyNextMonthStartTick(tickValue, ctx.calendarOptions);
    } catch (error) {
      snapshotFail(`${path}: invalid calendar tick (${error.message})`);
    }
    if (raw.effectiveFromTick !== expectedEffectiveTick) {
      snapshotFail(`${path}.effectiveFromTick: must start at next simulated month`);
    }
    const expectedPeriod = monthPeriodAtForSnapshot(expectedEffectiveTick, ctx.calendarOptions);
    if (raw.effectiveFromMonthPeriodId !== monthPeriodIdFor(expectedPeriod)
      || raw.effectiveFromMonthIndex !== expectedPeriod.periodIndex) {
      snapshotFail(`${path}.effectiveFromMonth: mismatch calendar`);
    }
    if (raw.baseCostScheduleVersion !== ctx.baseCostScheduleVersion) {
      snapshotFail(`${path}.baseCostScheduleVersion: mismatch`);
    }
    const investmentId = readBoundedString(raw.investmentId, `${path}.investmentId`, LIMITS.maxCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    if (investmentId !== costUpgradeInvestmentIdFor(upgradeId)) snapshotFail(`${path}.investmentId: mismatch`);
    const normalized = {
      version: raw.version,
      schemaVersion: raw.schemaVersion,
      units: raw.units,
      tickHz: raw.tickHz,
      kind: raw.kind,
      modifierEntryId,
      upgradeId,
      upgradeCatalogVersion: raw.upgradeCatalogVersion,
      category,
      modifierVersion,
      declaredEffectBasisPoints: raw.declaredEffectBasisPoints,
      effectiveBasisPoints: raw.effectiveBasisPoints,
      effectCapBasisPoints: raw.effectCapBasisPoints,
      currency: raw.currency,
      currencyMinorUnitsPerMajor: raw.currencyMinorUnitsPerMajor,
      tick: tickValue,
      effectiveFromTick: raw.effectiveFromTick,
      effectiveFromMonthPeriodId: raw.effectiveFromMonthPeriodId,
      effectiveFromMonthIndex: raw.effectiveFromMonthIndex,
      baseCostScheduleVersion: raw.baseCostScheduleVersion,
      investmentId,
    };
    if (raw.upgradeCatalogVersion !== ctx.upgradeCatalog.catalogVersion) {
      snapshotFail(`${path}.upgradeCatalogVersion: mismatch`);
    }
    return deepFreeze(normalized);
  }

  function monthPeriodAtForSnapshot(tickValue, calendarOptions) {
    try {
      return economyMonthPeriodAtTick(tickValue, calendarOptions);
    } catch (error) {
      snapshotFail(`calendar: ${error.message}`);
    }
  }

  function validateSnapshotActor(raw, path, vehicleId) {
    inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(raw, ACTOR_RECORD_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(raw, ACTOR_RECORD_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    if (raw.vehicleId !== vehicleId) snapshotFail(`${path}.vehicleId: mismatch`);
    const laneId = readBoundedString(raw.laneId, `${path}.laneId`, LIMITS.maxCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    if (!Array.isArray(raw.routePath) || raw.routePath.length === 0) {
      snapshotFail(`${path}.routePath: expected a non-empty lane route`);
    }
    const routePath = [];
    for (let index = 0; index < raw.routePath.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(raw.routePath, index)) snapshotFail(`${path}.routePath: sparse array`);
      const lane = readBoundedString(raw.routePath[index], `${path}.routePath[${index}]`, LIMITS.maxCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
      routePath.push(lane);
    }
    if (routePath[0] !== laneId || !routePath.includes(laneId)) {
      snapshotFail(`${path}.routePath: must contain laneId as its first lane`);
    }
    let routeAccess = raw.routeAccess;
    if (routeAccess !== null && typeof routeAccess !== 'string') snapshotFail(`${path}.routeAccess: expected string or null`);
    let incarnation = raw.incarnation;
    if (incarnation !== null && (typeof incarnation !== 'number' || !Number.isSafeInteger(incarnation) || incarnation < 0)) {
      snapshotFail(`${path}.incarnation: expected non-negative integer or null`);
    }
    return deepFreeze({ vehicleId, laneId, routePath: freezeArray(routePath), routeAccess, incarnation });
  }

  function validateSnapshotPurchase(raw, path, ctx) {
    inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(raw, PURCHASE_RECORD_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(raw, PURCHASE_RECORD_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    if (raw.version !== COMPANY_EVOLUTION_VERSION
      || raw.schemaVersion !== COMPANY_EVOLUTION_SCHEMA_VERSION
      || raw.units !== COMPANY_EVOLUTION_UNITS
      || raw.kind !== 'COMPANY_EVOLUTION_VEHICLE_PURCHASE') {
      snapshotFail(`${path}: unsupported purchase record version`);
    }
    const offerId = readBoundedString(raw.offerId, `${path}.offerId`, LIMITS.maxVersionCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    const offer = findOffer(ctx.offerCatalog, offerId);
    if (!offer) snapshotFail(`${path}.offerId: not in offer catalog`);
    if (raw.offerCatalogVersion !== ctx.offerCatalog.catalogVersion) snapshotFail(`${path}.offerCatalogVersion: mismatch`);
    if (raw.classId !== offer.classId || raw.requiredLevel !== offer.requiredLevel
      || raw.costMinorUnits !== offer.costMinorUnits) {
      snapshotFail(`${path}: purchase facts mismatch offer catalog`);
    }
    if (raw.purchaseId !== `company-evolution-purchase:${offerId}`) snapshotFail(`${path}.purchaseId: mismatch`);
    if (raw.driverKind !== 'TAXI') snapshotFail(`${path}.driverKind: expected TAXI`);
    const sequence = readPositiveSafeInteger(raw.sequence, `${path}.sequence`, ERROR_REASON.SNAPSHOT_INVALID);
    const tickValue = readNonNegativeSafeInteger(raw.tick, `${path}.tick`, ERROR_REASON.SNAPSHOT_INVALID);
    if (tickValue > ctx.tick) snapshotFail(`${path}.tick: after snapshot tick`);
    if (tickValue < ctx.epochStartTick) snapshotFail(`${path}.tick: precedes epochStartTick`);
    const vehicleId = readBoundedString(raw.vehicleId, `${path}.vehicleId`, LIMITS.maxCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    const slot = raw.slot;
    if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < 1 || slot > FLEET_LIMITS.slotMaximum) {
      snapshotFail(`${path}.slot: invalid fleet slot`);
    }
    if (raw.acquisitionValueMinorUnits !== offer.costMinorUnits
      || raw.remainingAcquisitionValueMinorUnits !== offer.costMinorUnits) {
      snapshotFail(`${path}: acquisition/remaining value mismatch without depreciation`);
    }
    if (raw.vehicleId !== vehicleId) snapshotFail(`${path}.vehicleId: mismatch`);
    const actor = validateSnapshotActor(raw.actor, `${path}.actor`, vehicleId);
    const investmentId = readBoundedString(raw.investmentId, `${path}.investmentId`, LIMITS.maxCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    if (investmentId !== vehiclePurchaseInvestmentIdFor(offerId)) snapshotFail(`${path}.investmentId: mismatch`);
    const investment = readSnapshotInvestment(raw.investment, `${path}.investment`);
    if (investment.investmentId !== investmentId
      || investment.referenceId !== offerId
      || investment.investmentKind !== COMPANY_INVESTMENT_KINDS.VEHICLE_PURCHASE
      || investment.amountMinorUnits !== offer.costMinorUnits
      || investment.tick !== tickValue) {
      snapshotFail(`${path}.investment: mismatch purchase facts`);
    }
    const levelBefore = readPositiveSafeInteger(raw.companyLevelBefore, `${path}.companyLevelBefore`, ERROR_REASON.SNAPSHOT_INVALID);
    const levelAfter = readPositiveSafeInteger(raw.companyLevelAfter, `${path}.companyLevelAfter`, ERROR_REASON.SNAPSHOT_INVALID);
    if (levelBefore < offer.requiredLevel || levelAfter < levelBefore || levelAfter > ctx.levelTable.maxLevel) {
      snapshotFail(`${path}: invalid level transition`);
    }
    const monthPeriodId = readBoundedString(raw.monthPeriodId, `${path}.monthPeriodId`, 2048, ERROR_REASON.SNAPSHOT_INVALID);
    if (monthPeriodId !== investment.monthPeriodId) snapshotFail(`${path}.monthPeriodId: mismatch investment`);
    const financeInvestment = ctx.financeGetInvestment(investmentId);
    if (!financeInvestment) snapshotFail(`${path}.investment: missing from restored company finance`, ERROR_REASON.FINANCE_MISMATCH);
    if (!makeInvestmentFingerprintOk(financeInvestment, {
      investmentId,
      amountMinorUnits: offer.costMinorUnits,
      investmentKind: COMPANY_INVESTMENT_KINDS.VEHICLE_PURCHASE,
      referenceId: offerId,
      tick: tickValue,
    })) {
      snapshotFail(`${path}.investment: restored company finance mismatch`, ERROR_REASON.FINANCE_MISMATCH);
    }
    return deepFreeze({
      version: raw.version,
      schemaVersion: raw.schemaVersion,
      units: raw.units,
      kind: raw.kind,
      purchaseId: raw.purchaseId,
      sequence,
      offerId,
      offerCatalogVersion: raw.offerCatalogVersion,
      classId: raw.classId,
      requiredLevel: raw.requiredLevel,
      costMinorUnits: raw.costMinorUnits,
      tick: tickValue,
      monthPeriodId,
      investmentId,
      investment,
      vehicleId,
      slot,
      driverKind: raw.driverKind,
      acquisitionValueMinorUnits: raw.acquisitionValueMinorUnits,
      remainingAcquisitionValueMinorUnits: raw.remainingAcquisitionValueMinorUnits,
      actor,
      companyLevelBefore: levelBefore,
      companyLevelAfter: levelAfter,
    });
  }

  function validateSnapshotUpgrade(raw, path, ctx) {
    inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(raw, UPGRADE_RECORD_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(raw, UPGRADE_RECORD_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    if (raw.version !== COMPANY_EVOLUTION_VERSION
      || raw.schemaVersion !== COMPANY_EVOLUTION_SCHEMA_VERSION
      || raw.units !== COMPANY_EVOLUTION_UNITS
      || raw.kind !== 'COMPANY_EVOLUTION_COST_UPGRADE') {
      snapshotFail(`${path}: unsupported upgrade record version`);
    }
    const upgradeId = readBoundedString(raw.upgradeId, `${path}.upgradeId`, LIMITS.maxVersionCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    const upgrade = findUpgrade(ctx.upgradeCatalog, upgradeId);
    if (!upgrade) snapshotFail(`${path}.upgradeId: not in upgrade catalog`);
    if (raw.upgradeCatalogVersion !== ctx.upgradeCatalog.catalogVersion) snapshotFail(`${path}.upgradeCatalogVersion: mismatch`);
    if (raw.category !== upgrade.category || raw.requiredLevel !== upgrade.requiredLevel
      || raw.costMinorUnits !== upgrade.costMinorUnits
      || raw.declaredEffectBasisPoints !== upgrade.declaredEffectBasisPoints
      || raw.effectiveBasisPoints !== upgrade.effectiveBasisPoints
      || raw.modifierVersion !== upgrade.modifierVersion) {
      snapshotFail(`${path}: upgrade facts mismatch catalog`);
    }
    const sequence = readPositiveSafeInteger(raw.sequence, `${path}.sequence`, ERROR_REASON.SNAPSHOT_INVALID);
    const tickValue = readNonNegativeSafeInteger(raw.tick, `${path}.tick`, ERROR_REASON.SNAPSHOT_INVALID);
    if (tickValue > ctx.tick) snapshotFail(`${path}.tick: after snapshot tick`);
    if (tickValue < ctx.epochStartTick) snapshotFail(`${path}.tick: precedes epochStartTick`);
    const investmentId = readBoundedString(raw.investmentId, `${path}.investmentId`, LIMITS.maxCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    if (investmentId !== costUpgradeInvestmentIdFor(upgradeId)) snapshotFail(`${path}.investmentId: mismatch`);
    const investment = readSnapshotInvestment(raw.investment, `${path}.investment`);
    if (investment.investmentId !== investmentId
      || investment.referenceId !== upgradeId
      || investment.investmentKind !== COMPANY_INVESTMENT_KINDS.COST_UPGRADE
      || investment.amountMinorUnits !== upgrade.costMinorUnits
      || investment.tick !== tickValue) {
      snapshotFail(`${path}.investment: mismatch upgrade facts`);
    }
    const financeInvestment = ctx.financeGetInvestment(investmentId);
    if (!financeInvestment) snapshotFail(`${path}.investment: missing from restored company finance`, ERROR_REASON.FINANCE_MISMATCH);
    if (!makeInvestmentFingerprintOk(financeInvestment, {
      investmentId,
      amountMinorUnits: upgrade.costMinorUnits,
      investmentKind: COMPANY_INVESTMENT_KINDS.COST_UPGRADE,
      referenceId: upgradeId,
      tick: tickValue,
    })) {
      snapshotFail(`${path}.investment: restored company finance mismatch`, ERROR_REASON.FINANCE_MISMATCH);
    }
    const modifierEntryId = readBoundedString(raw.modifierEntryId, `${path}.modifierEntryId`, LIMITS.maxCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    if (modifierEntryId !== costModifierEntryIdFor(upgradeId)) snapshotFail(`${path}.modifierEntryId: mismatch`);
    let expectedEffectiveTick;
    try {
      expectedEffectiveTick = economyNextMonthStartTick(tickValue, ctx.calendarOptions);
    } catch (error) {
      snapshotFail(`${path}: invalid calendar tick (${error.message})`);
    }
    if (raw.effectiveFromTick !== expectedEffectiveTick) snapshotFail(`${path}.effectiveFromTick: mismatch next month start`);
    const expectedPeriod = monthPeriodAtForSnapshot(expectedEffectiveTick, ctx.calendarOptions);
    if (raw.effectiveFromMonthPeriodId !== monthPeriodIdFor(expectedPeriod)
      || raw.effectiveFromMonthIndex !== expectedPeriod.periodIndex) {
      snapshotFail(`${path}.effectiveFromMonth: mismatch calendar`);
    }
    const monthPeriodId = readBoundedString(raw.monthPeriodId, `${path}.monthPeriodId`, 2048, ERROR_REASON.SNAPSHOT_INVALID);
    if (monthPeriodId !== investment.monthPeriodId) snapshotFail(`${path}.monthPeriodId: mismatch investment`);
    const levelBefore = readPositiveSafeInteger(raw.companyLevelBefore, `${path}.companyLevelBefore`, ERROR_REASON.SNAPSHOT_INVALID);
    const levelAfter = readPositiveSafeInteger(raw.companyLevelAfter, `${path}.companyLevelAfter`, ERROR_REASON.SNAPSHOT_INVALID);
    if (levelBefore < upgrade.requiredLevel || levelAfter < levelBefore || levelAfter > ctx.levelTable.maxLevel) {
      snapshotFail(`${path}: invalid level transition`);
    }
    return deepFreeze({
      version: raw.version,
      schemaVersion: raw.schemaVersion,
      units: raw.units,
      kind: raw.kind,
      upgradeId,
      upgradeCatalogVersion: raw.upgradeCatalogVersion,
      category: raw.category,
      requiredLevel: raw.requiredLevel,
      costMinorUnits: raw.costMinorUnits,
      tick: tickValue,
      monthPeriodId,
      sequence,
      investmentId,
      investment,
      modifierEntryId,
      declaredEffectBasisPoints: raw.declaredEffectBasisPoints,
      effectiveBasisPoints: raw.effectiveBasisPoints,
      effectiveFromTick: raw.effectiveFromTick,
      effectiveFromMonthPeriodId: raw.effectiveFromMonthPeriodId,
      effectiveFromMonthIndex: raw.effectiveFromMonthIndex,
      modifierVersion: raw.modifierVersion,
      companyLevelBefore: levelBefore,
      companyLevelAfter: levelAfter,
    });
  }

  function validateSnapshotJournalEntry(raw, path, ctx) {
    inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(raw, JOURNAL_ENTRY_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(raw, JOURNAL_ENTRY_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    if (raw.version !== COMPANY_EVOLUTION_VERSION
      || raw.schemaVersion !== COMPANY_EVOLUTION_SCHEMA_VERSION
      || raw.units !== COMPANY_EVOLUTION_UNITS
      || raw.kind !== 'COMPANY_EVOLUTION_INVESTMENT_JOURNAL_ENTRY') {
      snapshotFail(`${path}: unsupported journal entry version`);
    }
    const sequence = readPositiveSafeInteger(raw.sequence, `${path}.sequence`, ERROR_REASON.SNAPSHOT_INVALID);
    if (raw.journalEntryId !== journalEntryIdFor(sequence)) snapshotFail(`${path}.journalEntryId: mismatch`);
    if (raw.entryKind !== COMPANY_INVESTMENT_KINDS.VEHICLE_PURCHASE
      && raw.entryKind !== COMPANY_INVESTMENT_KINDS.COST_UPGRADE) {
      snapshotFail(`${path}.entryKind: invalid`);
    }
    const investmentId = readBoundedString(raw.investmentId, `${path}.investmentId`, LIMITS.maxCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    const investmentKind = raw.investmentKind;
    if (investmentKind !== raw.entryKind) snapshotFail(`${path}.investmentKind: mismatch entryKind`);
    const referenceId = readBoundedString(raw.referenceId, `${path}.referenceId`, LIMITS.maxVersionCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    const amountMinorUnits = readMinorPositive(raw.amountMinorUnits, `${path}.amountMinorUnits`, ERROR_REASON.SNAPSHOT_INVALID);
    const tickValue = readNonNegativeSafeInteger(raw.tick, `${path}.tick`, ERROR_REASON.SNAPSHOT_INVALID);
    if (tickValue > ctx.tick) snapshotFail(`${path}.tick: after snapshot tick`);
    if (tickValue < ctx.epochStartTick) snapshotFail(`${path}.tick: precedes epochStartTick`);
    const monthPeriodId = readBoundedString(raw.monthPeriodId, `${path}.monthPeriodId`, 2048, ERROR_REASON.SNAPSHOT_INVALID);
    const targetId = readBoundedString(raw.targetId, `${path}.targetId`, LIMITS.maxVersionCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    if (targetId !== referenceId) snapshotFail(`${path}.targetId: mismatch referenceId`);
    let vehicleId = raw.vehicleId;
    if (vehicleId !== null) vehicleId = readBoundedString(vehicleId, `${path}.vehicleId`, LIMITS.maxCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    let slot = raw.slot;
    if (slot !== null && (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < 1 || slot > FLEET_LIMITS.slotMaximum)) {
      snapshotFail(`${path}.slot: invalid`);
    }
    let modifierEntryId = raw.modifierEntryId;
    if (modifierEntryId !== null) {
      modifierEntryId = readBoundedString(modifierEntryId, `${path}.modifierEntryId`, LIMITS.maxCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    }
    if (raw.currency !== COMPANY_EVOLUTION_CURRENCY
      || raw.currencyMinorUnitsPerMajor !== COMPANY_EVOLUTION_CURRENCY_MINOR_UNITS_PER_MAJOR) {
      snapshotFail(`${path}.currency: expected SDA`);
    }
    if (raw.entryKind === COMPANY_INVESTMENT_KINDS.VEHICLE_PURCHASE) {
      if (raw.modifierEntryId !== null) snapshotFail(`${path}.modifierEntryId: vehicle purchase must not carry modifier`);
    } else if (raw.vehicleId !== null || raw.slot !== null) {
      snapshotFail(`${path}: cost upgrade must not carry vehicle`);
    }
    return deepFreeze({
      version: raw.version,
      schemaVersion: raw.schemaVersion,
      units: raw.units,
      kind: raw.kind,
      journalEntryId: raw.journalEntryId,
      sequence,
      entryKind: raw.entryKind,
      investmentId,
      investmentKind,
      referenceId,
      amountMinorUnits,
      tick: tickValue,
      monthPeriodId,
      targetId,
      vehicleId,
      slot,
      modifierEntryId,
      currency: raw.currency,
      currencyMinorUnitsPerMajor: raw.currencyMinorUnitsPerMajor,
    });
  }

  function restore(snapshotInput) {
    assertLive();
    if (!isFreshForRestore()) {
      fail(ERROR_REASON.RESTORE_NOT_EMPTY, 'restore: company evolution instance is not fresh');
    }
    inspectPlainRecord(snapshotInput, 'snapshot', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(snapshotInput, SNAPSHOT_KEY_SET, 'snapshot', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(snapshotInput, SNAPSHOT_KEYS, 'snapshot', ERROR_REASON.SNAPSHOT_INVALID);
    if (snapshotInput.version !== COMPANY_EVOLUTION_VERSION
      || snapshotInput.schemaVersion !== COMPANY_EVOLUTION_SCHEMA_VERSION
      || snapshotInput.units !== COMPANY_EVOLUTION_UNITS) {
      fail(ERROR_REASON.SNAPSHOT_VERSION, 'snapshot: unsupported version, schema or units');
    }
    if (snapshotInput.tickHz !== COMPANY_EVOLUTION_TICK_HZ) snapshotFail('snapshot.tickHz: expected 120');
    if (snapshotInput.currency !== COMPANY_EVOLUTION_CURRENCY
      || snapshotInput.currencyMinorUnitsPerMajor !== COMPANY_EVOLUTION_CURRENCY_MINOR_UNITS_PER_MAJOR) {
      snapshotFail('snapshot.currency: expected SDA');
    }
    if (snapshotInput.kind !== 'COMPANY_EVOLUTION_SNAPSHOT') snapshotFail('snapshot.kind: invalid');
    if (snapshotInput.historyScans !== 0
      || snapshotInput.xpWrites !== 0
      || snapshotInput.profileWrites !== 0
      || snapshotInput.economyWrites !== 0
      || snapshotInput.revenueLedgerWrites !== 0
      || snapshotInput.profileStoreWrites !== 0) {
      snapshotFail('snapshot: structural zero counters tampered');
    }
    if (!isPlainObject(snapshotInput.sideEffects)
      || !plainEqual(snapshotInput.sideEffects, COMPANY_EVOLUTION_SIDE_EFFECTS)) {
      snapshotFail('snapshot.sideEffects: structural zero side effects tampered');
    }
    const snapCalendar = snapshotInput.calendar;
    inspectPlainRecord(snapCalendar, 'snapshot.calendar', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(
      snapCalendar,
      ['clockConfig', 'epochStartTick', 'epochIndex', 'baseCostScheduleVersion'],
      'snapshot.calendar',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    requireFields(
      snapCalendar,
      ['clockConfig', 'epochStartTick', 'epochIndex', 'baseCostScheduleVersion'],
      'snapshot.calendar',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    let snapClockConfig;
    try {
      snapClockConfig = createEconomyClockConfig(snapCalendar.clockConfig);
    } catch (error) {
      snapshotFail(`snapshot.calendar.clockConfig: ${error.message}`);
    }
    const snapEpochStart = readNonNegativeSafeInteger(
      snapCalendar.epochStartTick,
      'snapshot.calendar.epochStartTick',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const snapEpochIndex = readNonNegativeSafeInteger(
      snapCalendar.epochIndex,
      'snapshot.calendar.epochIndex',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const snapBaseVersion = readVersion(
      snapCalendar.baseCostScheduleVersion,
      'snapshot.calendar.baseCostScheduleVersion',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (!plainEqual(snapClockConfig, clockConfig)
      || snapEpochStart !== epochStartTick
      || snapEpochIndex !== epochIndex
      || snapBaseVersion !== baseCostScheduleVersion) {
      snapshotFail('snapshot.calendar: does not match configured calendar/base schedule');
    }
    if (!plainEqual(snapshotInput.levelTable, levelTable)
      || !plainEqual(snapshotInput.offerCatalog, offerCatalog)
      || !plainEqual(snapshotInput.upgradeCatalog, upgradeCatalog)) {
      snapshotFail('snapshot catalogs: do not match configured catalogs');
    }
    let snapFleetBasis = snapshotInput.initialFleetAcquisitionBasisMinorUnits;
    if (snapFleetBasis !== null) {
      snapFleetBasis = readMinorNonNegative(
        snapFleetBasis,
        'snapshot.initialFleetAcquisitionBasisMinorUnits',
        ERROR_REASON.SNAPSHOT_INVALID,
      );
    }
    if (snapFleetBasis !== initialFleetBasis) {
      snapshotFail('snapshot.initialFleetAcquisitionBasisMinorUnits: mismatch configuration');
    }
    const snapLimits = snapshotInput.limits;
    inspectPlainRecord(snapLimits, 'snapshot.limits', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(snapLimits, ['maxJournalEntries', 'maxModifierEntries'], 'snapshot.limits', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(snapLimits, ['maxJournalEntries', 'maxModifierEntries'], 'snapshot.limits', ERROR_REASON.SNAPSHOT_INVALID);
    if (snapLimits.maxJournalEntries !== maxJournalEntries
      || snapLimits.maxModifierEntries !== maxModifierEntries) {
      snapshotFail('snapshot.limits: mismatch configuration');
    }
    const snapTick = readNonNegativeSafeInteger(snapshotInput.tick, 'snapshot.tick', ERROR_REASON.SNAPSHOT_INVALID);
    if (snapTick < snapEpochStart) snapshotFail('snapshot.tick: precedes epochStartTick');
    const highWater = readMinorNonNegative(
      snapshotInput.profitHighWaterMinorUnits,
      'snapshot.profitHighWaterMinorUnits',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (!isPlainObject(snapshotInput.companyLevel)) snapshotFail('snapshot.companyLevel: expected object');
    const snapLevel = snapshotInput.companyLevel;
    const expectedLevelInfo = computeCompanyLevel({
      investmentMinorUnits: Math.min(
        typeof snapLevel.investmentMinorUnits === 'number' ? snapLevel.investmentMinorUnits : 0,
        MAX_MINOR,
      ),
      profitHighWaterMinorUnits: highWater,
    }, levelTable);
    if (!plainEqual(snapLevel, expectedLevelInfo)) {
      snapshotFail('snapshot.companyLevel: inconsistent with reinvested-profit formula');
    }
    const calendarOptions = {
      config: snapClockConfig,
      epochStartTick: snapEpochStart,
      epochIndex: snapEpochIndex,
    };
    const ctx = {
      tick: snapTick,
      epochStartTick: snapEpochStart,
      calendarOptions,
      baseCostScheduleVersion: snapBaseVersion,
      levelTable,
      offerCatalog,
      upgradeCatalog,
      financeGetInvestment: (investmentId) => finance.getInvestment(investmentId),
    };

    if (!Array.isArray(snapshotInput.purchases)) snapshotFail('snapshot.purchases: expected array');
    if (!Array.isArray(snapshotInput.upgrades)) snapshotFail('snapshot.upgrades: expected array');
    if (!Array.isArray(snapshotInput.modifiers)) snapshotFail('snapshot.modifiers: expected array');
    if (!Array.isArray(snapshotInput.investmentJournal)) snapshotFail('snapshot.investmentJournal: expected array');

    const nextPurchaseById = new Map();
    const nextPurchaseOrder = [];
    const usedSlots = new Set();
    const usedVehicleIds = new Set();
    for (let index = 0; index < snapshotInput.purchases.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.purchases, index)) {
        snapshotFail(`snapshot.purchases[${index}]: sparse array`);
      }
      const purchase = validateSnapshotPurchase(
        snapshotInput.purchases[index],
        `snapshot.purchases[${index}]`,
        ctx,
      );
      if (nextPurchaseById.has(purchase.offerId)) snapshotFail(`snapshot.purchases[${index}]: duplicate offer ownership`);
      if (usedSlots.has(purchase.slot) || usedVehicleIds.has(purchase.vehicleId)) {
        snapshotFail(`snapshot.purchases[${index}]: duplicate vehicle slot/id`);
      }
      if (!fleet || typeof fleet.get !== 'function') {
        snapshotFail('snapshot.purchases: fleet port unavailable for slot verification', ERROR_REASON.FLEET_MISMATCH);
      }
      const liveVehicle = fleet.get(purchase.vehicleId);
      if (!liveVehicle || liveVehicle.vehicleId !== purchase.vehicleId
        || liveVehicle.slot !== purchase.slot
        || liveVehicle.classId !== purchase.classId
        || liveVehicle.driverKind !== 'TAXI') {
        snapshotFail(
          `snapshot.purchases[${index}]: fleet registry slot/vehicle mismatch (${purchase.vehicleId})`,
          ERROR_REASON.FLEET_MISMATCH,
        );
      }
      if (typeof fleet.getActor !== 'function') {
        snapshotFail('snapshot.purchases: fleet actor port cannot verify restored actor', ERROR_REASON.FLEET_MISMATCH);
      }
      const liveActor = fleet.getActor(purchase.vehicleId);
      if (!liveActor) {
        snapshotFail(
          `snapshot.purchases[${index}]: restored fleet actor missing (${purchase.vehicleId})`,
          ERROR_REASON.FLEET_MISMATCH,
        );
      }
      const normalizedLiveActor = normalizeActorRecord(liveActor, purchase.vehicleId);
      if (normalizedLiveActor === null
        || normalizedLiveActor.laneId !== purchase.actor.laneId
        || !plainEqual(normalizedLiveActor.routePath, purchase.actor.routePath)) {
        snapshotFail(
          `snapshot.purchases[${index}]: restored fleet actor route mismatch (${purchase.vehicleId})`,
          ERROR_REASON.FLEET_MISMATCH,
        );
      }
      usedSlots.add(purchase.slot);
      usedVehicleIds.add(purchase.vehicleId);
      nextPurchaseById.set(purchase.offerId, purchase);
      nextPurchaseOrder.push(purchase.offerId);
    }

    const nextUpgradeById = new Map();
    const nextUpgradeOrder = [];
    for (let index = 0; index < snapshotInput.upgrades.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.upgrades, index)) {
        snapshotFail(`snapshot.upgrades[${index}]: sparse array`);
      }
      const record = validateSnapshotUpgrade(
        snapshotInput.upgrades[index],
        `snapshot.upgrades[${index}]`,
        ctx,
      );
      if (nextUpgradeById.has(record.upgradeId)) snapshotFail(`snapshot.upgrades[${index}]: duplicate upgrade ownership`);
      nextUpgradeById.set(record.upgradeId, record);
      nextUpgradeOrder.push(record.upgradeId);
    }

    const nextModifierById = new Map();
    const nextModifierOrder = [];
    if (snapshotInput.modifiers.length !== nextUpgradeById.size) {
      snapshotFail('snapshot.modifiers: must match owned upgrades one-to-one');
    }
    for (let index = 0; index < snapshotInput.modifiers.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.modifiers, index)) {
        snapshotFail(`snapshot.modifiers[${index}]: sparse array`);
      }
      const modifier = validateSnapshotModifier(
        snapshotInput.modifiers[index],
        `snapshot.modifiers[${index}]`,
        ctx,
      );
      if (nextModifierById.has(modifier.modifierEntryId)) {
        snapshotFail(`snapshot.modifiers[${index}]: duplicate modifier entry id`);
      }
      const upgrade = nextUpgradeById.get(modifier.upgradeId);
      if (!upgrade || upgrade.modifierEntryId !== modifier.modifierEntryId
        || upgrade.effectiveFromTick !== modifier.effectiveFromTick
        || upgrade.effectiveFromMonthPeriodId !== modifier.effectiveFromMonthPeriodId
        || upgrade.effectiveFromMonthIndex !== modifier.effectiveFromMonthIndex
        || upgrade.investmentId !== modifier.investmentId) {
        snapshotFail(`snapshot.modifiers[${index}]: does not match owned upgrade`);
      }
      nextModifierById.set(modifier.modifierEntryId, modifier);
      nextModifierOrder.push(modifier.modifierEntryId);
    }

    const journalBySequence = new Map();
    if (snapshotInput.investmentJournal.length !== nextPurchaseById.size + nextUpgradeById.size) {
      snapshotFail('snapshot.investmentJournal: must contain every purchase/upgrade investment');
    }
    for (let index = 0; index < snapshotInput.investmentJournal.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.investmentJournal, index)) {
        snapshotFail(`snapshot.investmentJournal[${index}]: sparse array`);
      }
      const entry = validateSnapshotJournalEntry(
        snapshotInput.investmentJournal[index],
        `snapshot.investmentJournal[${index}]`,
        ctx,
      );
      if (journalBySequence.has(entry.sequence)) {
        snapshotFail(`snapshot.investmentJournal[${index}]: duplicate sequence`);
      }
      journalBySequence.set(entry.sequence, entry);
    }
    const expectedJournalCount = journalBySequence.size;
    for (let seq = 1; seq <= expectedJournalCount; seq += 1) {
      if (!journalBySequence.has(seq)) snapshotFail('snapshot.investmentJournal: sequence gap');
    }
    function checkJournalForRecord(record, purchaseOrUpgrade) {
      const entry = journalBySequence.get(record.sequence);
      if (!entry) snapshotFail('snapshot.investmentJournal: missing sequence for owned record');
      if (entry.investmentId !== record.investmentId
        || entry.referenceId !== (purchaseOrUpgrade === 'purchase' ? record.offerId : record.upgradeId)
        || entry.amountMinorUnits !== record.costMinorUnits
        || entry.tick !== record.tick
        || entry.monthPeriodId !== record.monthPeriodId
        || entry.investmentKind !== record.investment.investmentKind) {
        snapshotFail('snapshot.investmentJournal: entry does not match owned record');
      }
      if (purchaseOrUpgrade === 'purchase') {
        if (entry.entryKind !== COMPANY_INVESTMENT_KINDS.VEHICLE_PURCHASE
          || entry.vehicleId !== record.vehicleId
          || entry.slot !== record.slot
          || entry.modifierEntryId !== null) {
          snapshotFail('snapshot.investmentJournal: vehicle purchase mismatch');
        }
      } else if (entry.entryKind !== COMPANY_INVESTMENT_KINDS.COST_UPGRADE
        || entry.modifierEntryId !== record.modifierEntryId
        || entry.vehicleId !== null
        || entry.slot !== null) {
        snapshotFail('snapshot.investmentJournal: cost upgrade mismatch');
      }
    }
    for (const record of nextPurchaseById.values()) checkJournalForRecord(record, 'purchase');
    for (const record of nextUpgradeById.values()) checkJournalForRecord(record, 'upgrade');

    const applied = snapshotInput.appliedSchedule;
    inspectPlainRecord(applied, 'snapshot.appliedSchedule', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(applied, APPLIED_SCHEDULE_KEYS, 'snapshot.appliedSchedule', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(applied, APPLIED_SCHEDULE_KEYS, 'snapshot.appliedSchedule', ERROR_REASON.SNAPSHOT_INVALID);
    if (applied.baseCostScheduleVersion !== baseCostScheduleVersion) {
      snapshotFail('snapshot.appliedSchedule.baseCostScheduleVersion: mismatch');
    }
    const scheduleSyncTick = readNonNegativeSafeInteger(
      applied.scheduleSyncTick,
      'snapshot.appliedSchedule.scheduleSyncTick',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (scheduleSyncTick < snapEpochStart || scheduleSyncTick > snapTick) {
      snapshotFail('snapshot.appliedSchedule.scheduleSyncTick: outside [epochStartTick, tick]');
    }
    if (!Array.isArray(applied.appliedModifierIds)) snapshotFail('snapshot.appliedSchedule.appliedModifierIds: expected array');
    const appliedIds = [];
    for (let index = 0; index < applied.appliedModifierIds.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(applied.appliedModifierIds, index)) {
        snapshotFail('snapshot.appliedSchedule.appliedModifierIds: sparse array');
      }
      const id = readBoundedString(
        applied.appliedModifierIds[index],
        `snapshot.appliedSchedule.appliedModifierIds[${index}]`,
        LIMITS.maxCodeUnits,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (!nextModifierById.has(id)) snapshotFail('snapshot.appliedSchedule: unknown modifier id');
      appliedIds.push(id);
    }
    const expectedDueIds = nextModifierOrder
      .map((id) => nextModifierById.get(id))
      .filter((entry) => entry.effectiveFromTick <= scheduleSyncTick)
      .map((entry) => entry.modifierEntryId);
    if (!plainEqual(appliedIds, expectedDueIds)) {
      snapshotFail('snapshot.appliedSchedule: applied modifier ids inconsistent with scheduleSyncTick');
    }
    if (appliedIds.length > 0) {
      const dueEntries = expectedDueIds.map((id) => nextModifierById.get(id));
      let expectedDerived;
      try {
        expectedDerived = deriveModifiedCostSchedule(
          baseSchedule,
          dueEntries.map((entry) => ({
            category: entry.category,
            effectiveBasisPoints: entry.effectiveBasisPoints,
            modifierVersion: entry.modifierVersion,
            modifierEntryId: entry.modifierEntryId,
          })),
        );
      } catch (error) {
        snapshotFail(`snapshot.appliedSchedule: cannot derive schedule (${error.message})`);
      }
      if (applied.derivedScheduleVersion !== expectedDerived.costScheduleVersion) {
        snapshotFail('snapshot.appliedSchedule.derivedScheduleVersion: mismatch derived schedule');
      }
      let financeSchedule;
      try {
        financeSchedule = createCompanyCostSchedule(finance.schedule(applied.derivedScheduleVersion));
      } catch (error) {
        snapshotFail('snapshot.appliedSchedule: derived schedule missing from restored finance', ERROR_REASON.FINANCE_MISMATCH);
      }
      if (!plainEqual(financeSchedule, expectedDerived)) {
        snapshotFail('snapshot.appliedSchedule: restored finance derived schedule mismatch', ERROR_REASON.FINANCE_MISMATCH);
      }
    } else if (applied.derivedScheduleVersion !== null) {
      snapshotFail('snapshot.appliedSchedule.derivedScheduleVersion: must be null without applied modifiers');
    }

    const snapFinance = snapshotInput.financeState;
    inspectPlainRecord(snapFinance, 'snapshot.financeState', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(snapFinance, FINANCE_STATE_KEYS, 'snapshot.financeState', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(snapFinance, FINANCE_STATE_KEYS, 'snapshot.financeState', ERROR_REASON.SNAPSHOT_INVALID);
    let liveFinanceTick;
    let liveTotals;
    let liveActiveVersion;
    let liveInvestments;
    try {
      liveFinanceTick = financeTickNow();
      liveTotals = financeTotalsNow();
      liveActiveVersion = finance.activeCostScheduleVersion();
      liveInvestments = finance.investments();
    } catch (error) {
      snapshotFail(`restored company finance unavailable: ${error.message}`, ERROR_REASON.FINANCE_MISMATCH);
    }
    if (!Number.isSafeInteger(snapFinance.tick) || snapFinance.tick < 0 || liveFinanceTick !== snapFinance.tick) {
      snapshotFail('snapshot.financeState.tick: does not match restored company finance', ERROR_REASON.FINANCE_MISMATCH);
    }
    if (snapTick < snapFinance.tick) {
      snapshotFail('snapshot.tick: precedes snapshot finance tick');
    }
    if (snapFinance.cashMinorUnits !== liveTotals.cashMinorUnits) {
      snapshotFail('snapshot.financeState.cashMinorUnits: does not match restored company finance', ERROR_REASON.FINANCE_MISMATCH);
    }
    if (snapFinance.investmentsMinorUnits !== liveTotals.investmentsMinorUnits) {
      snapshotFail('snapshot.financeState.investmentsMinorUnits: does not match restored company finance', ERROR_REASON.FINANCE_MISMATCH);
    }
    if (snapFinance.investmentWrites !== liveTotals.investmentWrites) {
      snapshotFail('snapshot.financeState.investmentWrites: does not match restored company finance', ERROR_REASON.FINANCE_MISMATCH);
    }
    if (snapFinance.profitMinorUnits !== liveTotals.profitMinorUnits) {
      snapshotFail('snapshot.financeState.profitMinorUnits: does not match restored company finance', ERROR_REASON.FINANCE_MISMATCH);
    }
    if (snapFinance.activeCostScheduleVersion !== liveActiveVersion) {
      snapshotFail('snapshot.financeState.activeCostScheduleVersion: does not match restored company finance', ERROR_REASON.FINANCE_MISMATCH);
    }
    const expectedActiveVersion = appliedIds.length > 0
      ? applied.derivedScheduleVersion
      : baseCostScheduleVersion;
    if (liveActiveVersion !== expectedActiveVersion) {
      snapshotFail('snapshot applied schedule: does not match restored company finance active schedule', ERROR_REASON.FINANCE_MISMATCH);
    }
    const liveInvestmentIds = liveInvestments
      .map((item) => item.investmentId)
      .filter((id) => typeof id === 'string');
    if (!Array.isArray(snapFinance.investmentIds) || !plainEqual(liveInvestmentIds, snapFinance.investmentIds)) {
      snapshotFail('snapshot.financeState.investmentIds: does not match restored company finance', ERROR_REASON.FINANCE_MISMATCH);
    }
    for (const record of [...nextPurchaseById.values(), ...nextUpgradeById.values()]) {
      const liveInvestment = finance.getInvestment(record.investmentId);
      if (!liveInvestment || !plainEqual(liveInvestment, record.investment)) {
        snapshotFail(
          `snapshot investments: restored company finance missing/mismatched ${record.investmentId}`,
          ERROR_REASON.FINANCE_MISMATCH,
        );
      }
    }
    const computedLevel = computeCompanyLevel({
      investmentMinorUnits: liveTotals.investmentsMinorUnits,
      profitHighWaterMinorUnits: highWater,
    }, levelTable);
    if (!plainEqual(snapshotInput.companyLevel, computedLevel)) {
      snapshotFail('snapshot.companyLevel: does not match restored company finance investments/high-water', ERROR_REASON.FINANCE_MISMATCH);
    }
    const expectedFleetValue = fleetValueFor([...nextPurchaseById.values()]);
    if (!plainEqual(snapshotInput.fleetValue, expectedFleetValue)) {
      snapshotFail('snapshot.fleetValue: inconsistent with owned acquisition values');
    }
    const snapCounters = snapshotInput.counters;
    if (!isPlainObject(snapCounters)) snapshotFail('snapshot.counters: expected object');
    const allowedCounterKeys = new Set([...COMPANY_EVOLUTION_COUNTER_KEYS, 'refusalsByReason']);
    checkAllowedKeys(snapCounters, allowedCounterKeys, 'snapshot.counters', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(snapCounters, [...COMPANY_EVOLUTION_COUNTER_KEYS, 'refusalsByReason'], 'snapshot.counters', ERROR_REASON.SNAPSHOT_INVALID);
    const nextCounters = createCounters();
    for (const key of COMPANY_EVOLUTION_COUNTER_KEYS) {
      nextCounters[key] = readNonNegativeSafeInteger(snapCounters[key], `snapshot.counters.${key}`, ERROR_REASON.SNAPSHOT_INVALID);
    }
    if (!isPlainObject(snapCounters.refusalsByReason)) snapshotFail('snapshot.counters.refusalsByReason: expected object');
    checkAllowedKeys(
      snapCounters.refusalsByReason,
      Object.values(REFUSAL),
      'snapshot.counters.refusalsByReason',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    for (const reason of Object.values(REFUSAL)) {
      const value = snapCounters.refusalsByReason[reason];
      nextCounters.refusalsByReason[reason] = value === undefined
        ? 0
        : readNonNegativeSafeInteger(value, `snapshot.counters.refusalsByReason.${reason}`, ERROR_REASON.SNAPSHOT_INVALID);
    }
    if (nextCounters.purchasesAccepted !== nextPurchaseById.size
      || nextCounters.upgradesAccepted !== nextUpgradeById.size
      || nextCounters.purchasesAccepted + nextCounters.upgradesAccepted > nextCounters.investmentJournalWrites) {
      snapshotFail('snapshot.counters: accepted counts inconsistent with owned records');
    }
    let nextLastRefusal = null;
    if (snapshotInput.lastRefusal !== null) {
      inspectPlainRecord(snapshotInput.lastRefusal, 'snapshot.lastRefusal', ERROR_REASON.SNAPSHOT_INVALID);
      checkAllowedKeys(
        snapshotInput.lastRefusal,
        ['action', 'reason', 'targetId', 'tick', 'detail'],
        'snapshot.lastRefusal',
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      requireFields(
        snapshotInput.lastRefusal,
        ['action', 'reason', 'targetId', 'tick', 'detail'],
        'snapshot.lastRefusal',
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (!['VEHICLE_PURCHASE', 'COST_UPGRADE'].includes(snapshotInput.lastRefusal.action)
        || !REFUSAL_REASON_SET.has(snapshotInput.lastRefusal.reason)) {
        snapshotFail('snapshot.lastRefusal: invalid action/reason');
      }
      nextLastRefusal = deepFreeze({ ...snapshotInput.lastRefusal });
    }

    // All validation passed; commit state atomically.
    clockConfig = snapClockConfig;
    epochStartTick = snapEpochStart;
    epochIndex = snapEpochIndex;
    tickVar = snapTick;
    profitHighWaterMinorUnits = highWater;
    purchaseById = nextPurchaseById;
    purchaseOrder = nextPurchaseOrder;
    upgradeById = nextUpgradeById;
    upgradeOrder = nextUpgradeOrder;
    modifierById = nextModifierById;
    modifierOrder = nextModifierOrder;
    journalEntries = [];
    for (let seq = 1; seq <= expectedJournalCount; seq += 1) {
      journalEntries.push(journalBySequence.get(seq));
    }
    journalSequence = expectedJournalCount;
    appliedSchedule = {
      baseCostScheduleVersion,
      derivedScheduleVersion: applied.derivedScheduleVersion ?? null,
      appliedModifierIds: freezeArray(appliedIds),
      scheduleSyncTick,
    };
    counters = nextCounters;
    lastRefusal = nextLastRefusal;
    return deepFreeze({
      ...baseFields('COMPANY_EVOLUTION_RESTORE_RESULT'),
      restored: true,
      tick: tickVar,
      purchases: purchaseOrder.length,
      upgrades: upgradeOrder.length,
      companyLevel: computedLevel.level,
      ...ownershipFields(),
    });
  }

  function reset(resetInput = {}) {
    assertLive();
    const input = resetInput === undefined ? {} : resetInput;
    inspectPlainRecord(input, 'reset options');
    checkAllowedKeys(input, RESET_INPUT_KEY_SET, 'reset options');
    let startTick = initialEpochStartTick;
    if (hasOwn(input, 'tick')) {
      startTick = readNonNegativeSafeInteger(input.tick, 'reset.tick');
      if (startTick < initialEpochStartTick) fail(ERROR_REASON.INVALID_INPUT, 'reset.tick: precedes epochStartTick');
    }
    let preserveStats = false;
    if (hasOwn(input, 'preserveStats')) preserveStats = readBoolean(input.preserveStats, 'reset.preserveStats');
    const cleared = {
      purchases: purchaseById.size,
      upgrades: upgradeById.size,
      modifiers: modifierById.size,
      journalEntries: journalEntries.length,
    };
    purchaseById = new Map();
    purchaseOrder = [];
    upgradeById = new Map();
    upgradeOrder = [];
    modifierById = new Map();
    modifierOrder = [];
    journalEntries = [];
    journalSequence = 0;
    tickVar = startTick;
    clockConfig = initialConfig;
    epochStartTick = initialEpochStartTick;
    epochIndex = initialEpochIndex;
    profitHighWaterMinorUnits = 0;
    appliedSchedule = {
      baseCostScheduleVersion,
      derivedScheduleVersion: null,
      appliedModifierIds: [],
      scheduleSyncTick: startTick,
    };
    lastRefusal = null;
    if (!preserveStats) counters = createCounters();
    return deepFreeze({
      ...baseFields('COMPANY_EVOLUTION_RESET_RESULT'),
      fullReset: true,
      tick: startTick,
      clearedPurchases: cleared.purchases,
      clearedUpgrades: cleared.upgrades,
      clearedModifiers: cleared.modifiers,
      clearedJournalEntries: cleared.journalEntries,
      preserveStats,
      ...ownershipFields(),
    });
  }

  function stats() {
    if (disposed) {
      return deepFreeze({
        ...baseFields('COMPANY_EVOLUTION_STATS'),
        disposed: true,
        tick: 0,
        profitHighWaterMinorUnits: 0,
        companyLevel: 0,
        retainedPurchases: 0,
        retainedUpgrades: 0,
        retainedModifiers: 0,
        retainedJournalEntries: 0,
        maxJournalEntries,
        maxModifierEntries,
        counters: deepFreeze(createCounters()),
        lastRefusal: null,
        ...ownershipFields(),
      });
    }
    let totals;
    try {
      totals = financeTotalsNow();
    } catch {
      totals = null;
    }
    return deepFreeze({
      ...baseFields('COMPANY_EVOLUTION_STATS'),
      disposed: false,
      tick: tickVar,
      profitHighWaterMinorUnits: highWaterCandidate(totals ?? { profitMinorUnits: 0 }),
      companyLevel: totals ? currentLevelInfo(totals).level : 1,
      retainedPurchases: purchaseById.size,
      retainedUpgrades: upgradeById.size,
      retainedModifiers: modifierById.size,
      retainedJournalEntries: journalEntries.length,
      maxJournalEntries,
      maxModifierEntries,
      counters: deepFreeze(cloneCounters(counters)),
      lastRefusal,
      ...ownershipFields(),
    });
  }

  function dispose() {
    if (!disposed) {
      disposed = true;
      purchaseById = new Map();
      purchaseOrder = [];
      upgradeById = new Map();
      upgradeOrder = [];
      modifierById = new Map();
      modifierOrder = [];
      journalEntries = [];
      lastRefusal = null;
    }
    return deepFreeze({ disposed: true });
  }

  const api = {
    purchaseOffer,
    purchaseVehicleOffer: purchaseOffer,
    purchaseUpgrade,
    companyLevel,
    companyLevelDetails,
    costModifiers,
    pendingCostModifiers,
    activeCostModifiers,
    getPurchase,
    purchases,
    getUpgrade,
    upgrades,
    investmentJournal,
    modifiers,
    offers,
    readModel,
    sync,
    advanceTo,
    setTick,
    recordRideCost,
    applyFixedCosts,
    snapshot,
    restore,
    reset,
    stats,
    tick,
    dispose,
  };
  Object.defineProperty(api, 'disposed', {
    get() { return disposed; },
    enumerable: true,
  });
  Object.defineProperty(api, 'offerCatalog', {
    get() { return offerCatalog; },
    enumerable: true,
  });
  Object.defineProperty(api, 'upgradeCatalog', {
    get() { return upgradeCatalog; },
    enumerable: true,
  });
  Object.defineProperty(api, 'levelTable', {
    get() { return levelTable; },
    enumerable: true,
  });
  return Object.freeze(api);
}

/**
 * Composition factory over the real company finance ledger plus either a live
 * fleet-actors handle or an explicit registry + actor spawn/route port.
 */
export function createCompanyEvolutionComposition(optionsInput = {}) {
  const options = optionsInput === undefined ? {} : optionsInput;
  inspectPlainRecord(options, 'composition options', ERROR_REASON.INVALID_OPTIONS);
  const allowed = new Set([
    'finance',
    'fleet',
    'fleetActors',
    'registry',
    'actorPort',
    'levelTable',
    'offerCatalog',
    'upgradeCatalog',
    'clockConfig',
    'epochStartTick',
    'epochIndex',
    'tick',
    'initialFleetAcquisitionBasisMinorUnits',
    'maxJournalEntries',
    'maxModifierEntries',
    'baseCostScheduleVersion',
  ]);
  checkAllowedKeys(options, allowed, 'composition options', ERROR_REASON.INVALID_OPTIONS);
  const evolutionOptions = { ...options };
  delete evolutionOptions.fleet;
  delete evolutionOptions.fleetActors;
  delete evolutionOptions.registry;
  delete evolutionOptions.actorPort;
  let fleet = options.fleet ?? null;
  if (fleet === null && options.fleetActors !== undefined) {
    fleet = createFleetActorsEvolutionPort(options.fleetActors);
  } else if (fleet === null && (options.registry !== undefined || options.actorPort !== undefined)) {
    fleet = createFleetRegistryEvolutionPort({
      registry: options.registry,
      actorPort: options.actorPort,
    });
  }
  evolutionOptions.fleet = fleet;
  return createCompanyEvolution(evolutionOptions);
}

export const createCompanyEvolutionPort = createFleetRegistryEvolutionPort;
