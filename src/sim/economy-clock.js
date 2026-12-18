/**
 * Deterministic simulated economic clock, day/month rollovers, host suspension
 * gates and reporting epochs (PBI 322).
 *
 * Invariants: pure CPU ES module; no renderer, markup tree, wall clock, timer,
 * network or unseeded randomness dependency. The economic calendar is
 * reporting compression only: 1 economic day = 1,200 simulated seconds =
 * 144,000 fixed 120 Hz ticks; 1 economic month = 30 days = 4,320,000 ticks.
 * The clock advances only through explicit active steps; pause, lost focus,
 * hidden/offline page, paused panels and reload/snapshot restore never credit
 * time or emit rollover events. Every transition, epoch record and returned
 * read model is deeply frozen and derived from explicit integer ticks.
 *
 * Epochs open a new reporting series at the current authoritative tick without
 * erasing prior epoch records or event history; `openEpoch` models a session
 * return or explicit economic reset while `reset` is the separate low-level
 * full reset for clean fixtures. Epoch records keep `index`, `startTick`,
 * `resets` (cumulative `EXPLICIT_RESET` boundaries), `reason`, clock version,
 * config identity and config; a different clock configuration opens a new
 * reporting epoch through `reconfigure` and keeps every prior epoch under its
 * original model/config identity.
 *
 * Contract: `createEconomyClock(options)` returns `step`, `advance`,
 * `setHostState`, `date`, `readModel`, `epochHistory`, `events`, `openEpoch`,
 * `reconfigure`, `reset`, `snapshot`, `restore`, `stats` and `dispose`.
 * `createEconomyClockConfig`, `economyDateAtTick`, `economyDayPeriodAtTick`,
 * `economyMonthPeriodAtTick`, `economyNextMonthStartTick`,
 * `economyTicksForSeconds` and `economySecondsForTicks` are pure helpers.
 */
import { TICK_HZ } from './events.js';

export const ECONOMY_CLOCK_VERSION = '322-economy-clock-v1';
export const ECONOMY_CLOCK_SCHEMA_VERSION = 1;
export const ECONOMY_CLOCK_UNITS = 'SI';
export const ECONOMY_CLOCK_MODEL_VERSION = 'economy-clock-v1';
export const ECONOMY_CLOCK_TICK_HZ = TICK_HZ;
export const ECONOMY_DAY_SECONDS = 1200;
export const ECONOMY_DAY_TICKS = ECONOMY_DAY_SECONDS * ECONOMY_CLOCK_TICK_HZ;
export const ECONOMY_DAYS_PER_MONTH = 30;
export const ECONOMY_MONTH_SECONDS = ECONOMY_DAY_SECONDS * ECONOMY_DAYS_PER_MONTH;
export const ECONOMY_MONTH_TICKS = ECONOMY_DAY_TICKS * ECONOMY_DAYS_PER_MONTH;
export const ECONOMY_PROJECTION_MIN_EXPOSURE_SECONDS = 300;
export const ECONOMY_PROJECTION_MIN_EXPOSURE_TICKS =
  ECONOMY_PROJECTION_MIN_EXPOSURE_SECONDS * ECONOMY_CLOCK_TICK_HZ;

/** Closed event vocabulary emitted by the economic clock. */
export const ECONOMY_CLOCK_EVENTS = Object.freeze({
  DAY_ROLLOVER: 'DAY_ROLLOVER',
  MONTH_ROLLOVER: 'MONTH_ROLLOVER',
  EPOCH_OPENED: 'EPOCH_OPENED',
});
const EVENT_TYPE_SET = new Set(Object.values(ECONOMY_CLOCK_EVENTS));

export const ECONOMY_ROLLOVER_REASONS = Object.freeze({
  TICKS_ELAPSED: 'TICKS_ELAPSED',
});

/** Closed reasons recorded on an epoch record. */
export const ECONOMY_EPOCH_REASONS = Object.freeze({
  INITIAL: 'INITIAL',
  SESSION_RETURN: 'SESSION_RETURN',
  EXPLICIT_RESET: 'EXPLICIT_RESET',
  CLOCK_CONFIG_CHANGE: 'CLOCK_CONFIG_CHANGE',
});
const EPOCH_REASON_SET = new Set(Object.values(ECONOMY_EPOCH_REASONS));

/** Closed reasons accepted by `openEpoch` (public epoch boundaries). */
export const ECONOMY_OPEN_EPOCH_REASONS = Object.freeze({
  SESSION_RETURN: 'SESSION_RETURN',
  EXPLICIT_RESET: 'EXPLICIT_RESET',
});
const OPEN_EPOCH_REASON_SET = new Set(Object.values(ECONOMY_OPEN_EPOCH_REASONS));

/** Closed host-suspension reasons; clock advancement stops while any is active. */
export const ECONOMY_SUSPENSION_REASONS = Object.freeze({
  PAUSED: 'PAUSED',
  FOCUS_LOST: 'FOCUS_LOST',
  PAGE_HIDDEN: 'PAGE_HIDDEN',
  OFFLINE: 'OFFLINE',
  PANEL_PAUSED: 'PANEL_PAUSED',
});
export const ECONOMY_SUSPENSION_REASON_LIST = Object.freeze([
  ECONOMY_SUSPENSION_REASONS.PAUSED,
  ECONOMY_SUSPENSION_REASONS.FOCUS_LOST,
  ECONOMY_SUSPENSION_REASONS.PAGE_HIDDEN,
  ECONOMY_SUSPENSION_REASONS.OFFLINE,
  ECONOMY_SUSPENSION_REASONS.PANEL_PAUSED,
]);

export const ECONOMY_CLOCK_LIMITS = Object.freeze({
  minDaySeconds: 1,
  maxDaySeconds: 86_400,
  minDaysPerMonth: 1,
  maxDaysPerMonth: 366,
  maxIdCodeUnits: 128,
  defaultMaxEvents: 4096,
  hardMaxEvents: 16_384,
  defaultMaxEpochs: 1024,
  hardMaxEpochs: 4096,
});

export const ECONOMY_CLOCK_DEFAULTS = Object.freeze({
  clockVersion: ECONOMY_CLOCK_MODEL_VERSION,
  tickHz: ECONOMY_CLOCK_TICK_HZ,
  daySeconds: ECONOMY_DAY_SECONDS,
  daysPerMonth: ECONOMY_DAYS_PER_MONTH,
  startTick: 0,
  maxEvents: ECONOMY_CLOCK_LIMITS.defaultMaxEvents,
  maxEpochs: ECONOMY_CLOCK_LIMITS.defaultMaxEpochs,
});

/** Closed error reasons; thrown errors carry one of these codes. */
export const ECONOMY_CLOCK_ERROR_REASONS = Object.freeze({
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_CONFIG: 'INVALID_CONFIG',
  UNSUPPORTED_TICK_RATE: 'UNSUPPORTED_TICK_RATE',
  INVALID_CLOCK_VERSION: 'INVALID_CLOCK_VERSION',
  INVALID_DAY_SECONDS: 'INVALID_DAY_SECONDS',
  INVALID_DAYS_PER_MONTH: 'INVALID_DAYS_PER_MONTH',
  CONFIG_UNCHANGED: 'CONFIG_UNCHANGED',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  TICK_OVERFLOW: 'TICK_OVERFLOW',
  INVALID_COUNT: 'INVALID_COUNT',
  INVALID_EPOCH_INDEX: 'INVALID_EPOCH_INDEX',
  INVALID_EPOCH_REASON: 'INVALID_EPOCH_REASON',
  EPOCH_HISTORY_LIMIT: 'EPOCH_HISTORY_LIMIT',
  INVALID_HOST_STATE: 'INVALID_HOST_STATE',
  INVALID_BOOLEAN: 'INVALID_BOOLEAN',
  INVALID_LIMIT: 'INVALID_LIMIT',
  INVALID_SECONDS: 'INVALID_SECONDS',
  INVALID_TICKS: 'INVALID_TICKS',
  INVALID_SNAPSHOT: 'INVALID_SNAPSHOT',
  SNAPSHOT_VERSION: 'SNAPSHOT_VERSION',
  RESTORE_NOT_EMPTY: 'RESTORE_NOT_EMPTY',
  COUNTER_INVALID: 'COUNTER_INVALID',
  EVENT_INVALID: 'EVENT_INVALID',
  EPOCH_INVALID: 'EPOCH_INVALID',
  DISPOSED: 'DISPOSED',
});

export class EconomyClockError extends Error {
  constructor(message, reason, details) {
    super(message);
    this.name = 'EconomyClockError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

const ERROR_REASON = ECONOMY_CLOCK_ERROR_REASONS;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

const CONFIG_BASE_KEYS = Object.freeze([
  'clockVersion',
  'tickHz',
  'daySeconds',
  'daysPerMonth',
]);
const CONFIG_DERIVED_KEYS = Object.freeze(['dayTicks', 'monthTicks', 'configId']);
const CONFIG_ALL_KEYS = Object.freeze([...CONFIG_BASE_KEYS, ...CONFIG_DERIVED_KEYS]);
const CONFIG_ALL_KEY_SET = new Set(CONFIG_ALL_KEYS);

const OPTION_KEYS = Object.freeze([
  'clockVersion',
  'tickHz',
  'daySeconds',
  'daysPerMonth',
  'startTick',
  'maxEvents',
  'maxEpochs',
  'hostState',
]);
const OPTION_KEY_SET = new Set(OPTION_KEYS);

const HOST_STATE_KEYS = Object.freeze([
  'paused',
  'focused',
  'visible',
  'offline',
  'panelPaused',
]);
const HOST_STATE_KEY_SET = new Set(HOST_STATE_KEYS);
const DEFAULT_HOST_STATE = Object.freeze({
  paused: false,
  focused: true,
  visible: true,
  offline: false,
  panelPaused: false,
});

const PERIOD_OPTION_KEYS = Object.freeze(['epochStartTick', 'epochIndex', 'config']);
const PERIOD_OPTION_KEY_SET = new Set(PERIOD_OPTION_KEYS);

const EPOCH_KEYS = Object.freeze([
  'index',
  'startTick',
  'resets',
  'reason',
  'economyClockVersion',
  'configId',
  'config',
]);
const EPOCH_KEY_SET = new Set(EPOCH_KEYS);

const SNAPSHOT_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'originTick',
  'tick',
  'hostState',
  'config',
  'epoch',
  'epochs',
  'events',
  'counters',
]);
const SNAPSHOT_KEY_SET = new Set(SNAPSHOT_KEYS);

const COUNTER_KEYS = Object.freeze([
  'activeTicks',
  'suspendedTicks',
  'dayRollovers',
  'monthRollovers',
  'epochsOpened',
  'explicitResets',
  'eventsEmitted',
  'eventsEvicted',
]);
const COUNTER_KEY_SET = new Set(COUNTER_KEYS);
const SUSPENDED_BY_REASON_KEYS = ECONOMY_SUSPENSION_REASON_LIST;

const ROLLOVER_EVENT_KEYS = Object.freeze([
  'type',
  'reason',
  'tick',
  'epochIndex',
  'economyClockVersion',
  'configId',
  'dayIndex',
  'monthIndex',
  'day',
  'month',
  'dayNumber',
  'monthNumber',
]);
const ROLLOVER_EVENT_KEY_SET = new Set(ROLLOVER_EVENT_KEYS);
const EPOCH_EVENT_KEYS = Object.freeze([
  'type',
  'reason',
  'tick',
  'epochIndex',
  'resets',
  'economyClockVersion',
  'configId',
]);
const EPOCH_EVENT_KEY_SET = new Set(EPOCH_EVENT_KEYS);

const EMPTY = Object.freeze([]);

/* -------------------------------------------------------------------------- */
/* Generic validation helpers                                                 */
/* -------------------------------------------------------------------------- */

function fail(reason, message, details) {
  throw new EconomyClockError(message, reason, details);
}

function inspectPlainRecord(value, path, shapeReason = ERROR_REASON.INVALID_INPUT) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(shapeReason, `${path}: expected a plain object`);
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    fail(shapeReason, `${path}: expected a plain object`);
  }
  if (proto !== Object.prototype && proto !== null) {
    fail(ERROR_REASON.NON_PLAIN_OBJECT, `${path}: expected a plain object`);
  }
  let symbols;
  try {
    symbols = Object.getOwnPropertySymbols(value);
  } catch {
    fail(shapeReason, `${path}: expected a plain object`);
  }
  if (symbols.length > 0) {
    fail(ERROR_REASON.SYMBOL_FIELD, `${path}: symbol keys are not allowed`);
  }
  let names;
  try {
    names = Object.getOwnPropertyNames(value);
  } catch {
    fail(shapeReason, `${path}: expected a plain object`);
  }
  for (const key of names) {
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      fail(shapeReason, `${path}.${key}: is not inspectable`);
    }
    if (!descriptor) continue;
    if (descriptor.get || descriptor.set) {
      fail(ERROR_REASON.ACCESSOR_FIELD, `${path}.${key}: accessor properties are not allowed`);
    }
    if (!descriptor.enumerable) {
      fail(ERROR_REASON.NON_ENUMERABLE_FIELD, `${path}.${key}: non-enumerable properties are not allowed`);
    }
  }
  return value;
}

function checkAllowedKeys(record, allowedSet, path) {
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) {
      fail(ERROR_REASON.UNKNOWN_FIELD, `${path}.${key}: unknown field`, { field: key });
    }
  }
}

function requireFields(record, keys, path, reason = ERROR_REASON.MISSING_FIELD) {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) {
      fail(reason, `${path}.${key}: is required`, { field: key });
    }
  }
}

function readNonNegativeSafeInteger(value, path, reason) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(reason, `${path}: expected a non-negative safe integer`);
  }
  return value;
}

function readPositiveSafeInteger(value, path, reason) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail(reason, `${path}: expected a positive safe integer`);
  }
  return value;
}

function readBoolean(value, path, reason = ERROR_REASON.INVALID_BOOLEAN) {
  if (typeof value !== 'boolean') {
    fail(reason, `${path}: expected a boolean`);
  }
  return value;
}

function readBoundedString(value, path, maxLength, reason) {
  if (typeof value !== 'string') {
    fail(reason, `${path}: expected a string`);
  }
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

function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  }
  Object.freeze(value);
  return value;
}

function freezeArray(items) {
  return Object.freeze(items.slice());
}

/* -------------------------------------------------------------------------- */
/* Configuration and clock conversions                                        */
/* -------------------------------------------------------------------------- */

/**
 * Validate and normalize a versioned clock configuration. Accepts the four
 * base fields (`clockVersion`, `tickHz`, `daySeconds`, `daysPerMonth`) or a
 * complete normalized configuration whose derived fields must match exactly.
 */
export function createEconomyClockConfig(rawInput = {}) {
  const input = rawInput === undefined ? {} : rawInput;
  inspectPlainRecord(input, 'config', ERROR_REASON.INVALID_CONFIG);
  checkAllowedKeys(input, CONFIG_ALL_KEY_SET, 'config');
  const has = (key) => Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined;

  let clockVersion = ECONOMY_CLOCK_MODEL_VERSION;
  if (has('clockVersion')) {
    clockVersion = readBoundedString(
      input.clockVersion,
      'config.clockVersion',
      ECONOMY_CLOCK_LIMITS.maxIdCodeUnits,
      ERROR_REASON.INVALID_CLOCK_VERSION,
    );
  }
  let tickHz = ECONOMY_CLOCK_TICK_HZ;
  if (has('tickHz')) {
    if (input.tickHz !== ECONOMY_CLOCK_TICK_HZ) {
      fail(
        ERROR_REASON.UNSUPPORTED_TICK_RATE,
        `config.tickHz: only the fixed ${ECONOMY_CLOCK_TICK_HZ} Hz tick rate is supported`,
      );
    }
    tickHz = input.tickHz;
  }
  let daySeconds = ECONOMY_DAY_SECONDS;
  if (has('daySeconds')) {
    const value = input.daySeconds;
    if (typeof value !== 'number'
      || !Number.isSafeInteger(value)
      || value < ECONOMY_CLOCK_LIMITS.minDaySeconds
      || value > ECONOMY_CLOCK_LIMITS.maxDaySeconds) {
      fail(
        ERROR_REASON.INVALID_DAY_SECONDS,
        `config.daySeconds: expected an integer in ${ECONOMY_CLOCK_LIMITS.minDaySeconds}..${ECONOMY_CLOCK_LIMITS.maxDaySeconds}`,
      );
    }
    daySeconds = value;
  }
  let daysPerMonth = ECONOMY_DAYS_PER_MONTH;
  if (has('daysPerMonth')) {
    const value = input.daysPerMonth;
    if (typeof value !== 'number'
      || !Number.isSafeInteger(value)
      || value < ECONOMY_CLOCK_LIMITS.minDaysPerMonth
      || value > ECONOMY_CLOCK_LIMITS.maxDaysPerMonth) {
      fail(
        ERROR_REASON.INVALID_DAYS_PER_MONTH,
        `config.daysPerMonth: expected an integer in ${ECONOMY_CLOCK_LIMITS.minDaysPerMonth}..${ECONOMY_CLOCK_LIMITS.maxDaysPerMonth}`,
      );
    }
    daysPerMonth = value;
  }

  const dayTicks = daySeconds * tickHz;
  const monthTicks = dayTicks * daysPerMonth;
  if (!Number.isSafeInteger(dayTicks) || !Number.isSafeInteger(monthTicks)) {
    fail(ERROR_REASON.INVALID_CONFIG, 'config: derived tick counts exceed safe integer range');
  }
  const configId = `${clockVersion}:${tickHz}hz:${daySeconds}s:${daysPerMonth}d`;
  const derived = { dayTicks, monthTicks, configId };
  for (const key of CONFIG_DERIVED_KEYS) {
    if (has(key) && input[key] !== derived[key]) {
      fail(ERROR_REASON.INVALID_CONFIG, `config.${key}: does not match derived value`);
    }
  }
  return deepFreeze({
    clockVersion,
    tickHz,
    daySeconds,
    daysPerMonth,
    dayTicks,
    monthTicks,
    configId,
  });
}

export const DEFAULT_ECONOMY_CLOCK_CONFIG = createEconomyClockConfig();

function resolveConfig(input) {
  if (input === undefined) return DEFAULT_ECONOMY_CLOCK_CONFIG;
  return createEconomyClockConfig(input);
}

function configsEqual(left, right) {
  return left.configId === right.configId
    && left.clockVersion === right.clockVersion
    && left.tickHz === right.tickHz
    && left.daySeconds === right.daySeconds
    && left.daysPerMonth === right.daysPerMonth
    && left.dayTicks === right.dayTicks
    && left.monthTicks === right.monthTicks;
}

function snapshotConfig(raw, path) {
  try {
    return createEconomyClockConfig(raw);
  } catch (error) {
    if (error instanceof EconomyClockError) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}: invalid clock config (${error.reason})`);
    }
    throw error;
  }
}

/** Convert simulated seconds to exact 120 Hz ticks; fractional ticks refused. */
export function economyTicksForSeconds(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    fail(ERROR_REASON.INVALID_SECONDS, 'seconds: expected a finite non-negative number');
  }
  const ticks = seconds * ECONOMY_CLOCK_TICK_HZ;
  if (!Number.isSafeInteger(ticks)) {
    fail(
      ERROR_REASON.INVALID_SECONDS,
      `seconds: ${seconds} does not convert to an exact integer number of ${ECONOMY_CLOCK_TICK_HZ} Hz ticks`,
    );
  }
  return ticks;
}

/** Convert explicit ticks to simulated seconds. */
export function economySecondsForTicks(ticks) {
  const value = readNonNegativeSafeInteger(ticks, 'ticks', ERROR_REASON.INVALID_TICKS);
  return value / ECONOMY_CLOCK_TICK_HZ;
}

/* -------------------------------------------------------------------------- */
/* Host suspension gates                                                      */
/* -------------------------------------------------------------------------- */

function normalizeHostState(base, patchInput, path) {
  const patch = patchInput === undefined ? {} : patchInput;
  inspectPlainRecord(patch, path, ERROR_REASON.INVALID_HOST_STATE);
  checkAllowedKeys(patch, HOST_STATE_KEY_SET, path);
  const next = {
    paused: base.paused,
    focused: base.focused,
    visible: base.visible,
    offline: base.offline,
    panelPaused: base.panelPaused,
  };
  for (const key of HOST_STATE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      next[key] = readBoolean(patch[key], `${path}.${key}`);
    }
  }
  return deepFreeze(next);
}

function readFullHostState(raw, path) {
  inspectPlainRecord(raw, path, ERROR_REASON.INVALID_SNAPSHOT);
  checkAllowedKeys(raw, HOST_STATE_KEY_SET, path);
  requireFields(raw, HOST_STATE_KEYS, path, ERROR_REASON.INVALID_SNAPSHOT);
  for (const key of HOST_STATE_KEYS) {
    if (typeof raw[key] !== 'boolean') {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.${key}: expected a boolean`);
    }
  }
  return deepFreeze({
    paused: raw.paused,
    focused: raw.focused,
    visible: raw.visible,
    offline: raw.offline,
    panelPaused: raw.panelPaused,
  });
}

function suspensionReasonsFor(host) {
  const reasons = [];
  if (host.paused) reasons.push(ECONOMY_SUSPENSION_REASONS.PAUSED);
  if (!host.focused) reasons.push(ECONOMY_SUSPENSION_REASONS.FOCUS_LOST);
  if (!host.visible) reasons.push(ECONOMY_SUSPENSION_REASONS.PAGE_HIDDEN);
  if (host.offline) reasons.push(ECONOMY_SUSPENSION_REASONS.OFFLINE);
  if (host.panelPaused) reasons.push(ECONOMY_SUSPENSION_REASONS.PANEL_PAUSED);
  return reasons;
}

/* -------------------------------------------------------------------------- */
/* Pure calendar helpers                                                      */
/* -------------------------------------------------------------------------- */

function readPeriodOptions(optionsInput) {
  const options = optionsInput === undefined ? {} : optionsInput;
  inspectPlainRecord(options, 'options', ERROR_REASON.INVALID_INPUT);
  checkAllowedKeys(options, PERIOD_OPTION_KEY_SET, 'options');
  const has = (key) => Object.prototype.hasOwnProperty.call(options, key) && options[key] !== undefined;
  const epochStartTick = has('epochStartTick')
    ? readNonNegativeSafeInteger(options.epochStartTick, 'options.epochStartTick', ERROR_REASON.INVALID_TICK)
    : 0;
  const epochIndex = has('epochIndex')
    ? readNonNegativeSafeInteger(options.epochIndex, 'options.epochIndex', ERROR_REASON.INVALID_EPOCH_INDEX)
    : 0;
  const config = resolveConfig(has('config') ? options.config : undefined);
  return { epochStartTick, epochIndex, config };
}

function buildDate(config, tick, epochStartTick, epochIndex) {
  const elapsedTicks = tick - epochStartTick;
  const dayIndex = Math.floor(elapsedTicks / config.dayTicks);
  const monthIndex = Math.floor(elapsedTicks / config.monthTicks);
  const tickInDay = elapsedTicks - dayIndex * config.dayTicks;
  const tickInMonth = elapsedTicks - monthIndex * config.monthTicks;
  const dayOfMonth = (dayIndex % config.daysPerMonth) + 1;
  const dayStartTick = epochStartTick + dayIndex * config.dayTicks;
  const dayEndTick = dayStartTick + config.dayTicks;
  const monthStartTick = epochStartTick + monthIndex * config.monthTicks;
  const monthEndTick = monthStartTick + config.monthTicks;
  return deepFreeze({
    tick,
    epochIndex,
    epochStartTick,
    elapsedTicks,
    economyClockVersion: config.clockVersion,
    configId: config.configId,
    dayIndex,
    monthIndex,
    day: dayOfMonth,
    month: monthIndex + 1,
    dayOfMonth,
    dayNumber: dayIndex + 1,
    monthNumber: monthIndex + 1,
    tickInDay,
    tickInMonth,
    dayStartTick,
    dayEndTick,
    monthStartTick,
    monthEndTick,
    secondOfDay: Math.floor(tickInDay / config.tickHz),
    secondsIntoDay: tickInDay / config.tickHz,
  });
}

/**
 * Pure tick-to-simulated-calendar read model. The epoch/calendar series starts
 * at `epochStartTick` with simulated day 1 and month 1; days are 1..daysPerMonth
 * and bounds are half-open `[startTick, endTick)`.
 */
export function economyDateAtTick(tickInput, optionsInput = {}) {
  const tick = readNonNegativeSafeInteger(tickInput, 'tick', ERROR_REASON.INVALID_TICK);
  const options = readPeriodOptions(optionsInput);
  const {
    epochStartTick, epochIndex, config,
  } = options;
  if (tick < epochStartTick) {
    fail(ERROR_REASON.STALE_TICK, 'tick: precedes epochStartTick');
  }
  return buildDate(config, tick, epochStartTick, epochIndex);
}

function readPeriodBase(tickInput, optionsInput, kind) {
  const date = economyDateAtTick(tickInput, optionsInput);
  const isDay = kind === 'DAY';
  return deepFreeze({
    kind,
    periodIndex: isDay ? date.dayIndex : date.monthIndex,
    epochIndex: date.epochIndex,
    tick: date.tick,
    startTick: isDay ? date.dayStartTick : date.monthStartTick,
    endTick: isDay ? date.dayEndTick : date.monthEndTick,
    durationTicks: isDay ? date.dayEndTick - date.dayStartTick : date.monthEndTick - date.monthStartTick,
    economyClockVersion: date.economyClockVersion,
    configId: date.configId,
    dayIndex: date.dayIndex,
    monthIndex: date.monthIndex,
    day: date.day,
    month: date.month,
    dayOfMonth: date.dayOfMonth,
    dayNumber: date.dayNumber,
    monthNumber: date.monthNumber,
  });
}

/** Half-open day period `[startTick, endTick)` containing `tick`. */
export function economyDayPeriodAtTick(tickInput, optionsInput = {}) {
  return readPeriodBase(tickInput, optionsInput, 'DAY');
}

/** Half-open month period `[startTick, endTick)` containing `tick`. */
export function economyMonthPeriodAtTick(tickInput, optionsInput = {}) {
  return readPeriodBase(tickInput, optionsInput, 'MONTH');
}

/** Absolute tick of the next simulated month start strictly after `tick`. */
export function economyNextMonthStartTick(tickInput, optionsInput = {}) {
  const date = economyDateAtTick(tickInput, optionsInput);
  return date.monthEndTick;
}

/* -------------------------------------------------------------------------- */
/* Counters, epochs and events                                                */
/* -------------------------------------------------------------------------- */

function createCounters() {
  const suspendedByReason = {};
  for (const reason of SUSPENDED_BY_REASON_KEYS) suspendedByReason[reason] = 0;
  return {
    activeTicks: 0,
    suspendedTicks: 0,
    dayRollovers: 0,
    monthRollovers: 0,
    epochsOpened: 0,
    explicitResets: 0,
    eventsEmitted: 0,
    eventsEvicted: 0,
    suspendedByReason,
  };
}

function cloneCounters(source) {
  const out = {};
  for (const key of COUNTER_KEYS) out[key] = source[key];
  const suspendedByReason = {};
  for (const reason of SUSPENDED_BY_REASON_KEYS) {
    suspendedByReason[reason] = source.suspendedByReason[reason];
  }
  out.suspendedByReason = suspendedByReason;
  return out;
}

function makeEpochRecord(index, startTick, resets, reason, config) {
  return deepFreeze({
    index,
    startTick,
    resets,
    reason,
    economyClockVersion: config.clockVersion,
    configId: config.configId,
    config,
  });
}

function makeDayRolloverEvent(epoch, boundaryTick, dayIndex) {
  const config = epoch.config;
  const monthIndex = Math.floor(dayIndex / config.daysPerMonth);
  const dayOfMonth = (dayIndex % config.daysPerMonth) + 1;
  return deepFreeze({
    type: ECONOMY_CLOCK_EVENTS.DAY_ROLLOVER,
    reason: ECONOMY_ROLLOVER_REASONS.TICKS_ELAPSED,
    tick: boundaryTick,
    epochIndex: epoch.index,
    economyClockVersion: config.clockVersion,
    configId: config.configId,
    dayIndex,
    monthIndex,
    day: dayOfMonth,
    month: monthIndex + 1,
    dayNumber: dayIndex + 1,
    monthNumber: monthIndex + 1,
  });
}

function makeMonthRolloverEvent(epoch, boundaryTick, monthIndex) {
  const config = epoch.config;
  const dayIndex = monthIndex * config.daysPerMonth;
  return deepFreeze({
    type: ECONOMY_CLOCK_EVENTS.MONTH_ROLLOVER,
    reason: ECONOMY_ROLLOVER_REASONS.TICKS_ELAPSED,
    tick: boundaryTick,
    epochIndex: epoch.index,
    economyClockVersion: config.clockVersion,
    configId: config.configId,
    dayIndex,
    monthIndex,
    day: 1,
    month: monthIndex + 1,
    dayNumber: dayIndex + 1,
    monthNumber: monthIndex + 1,
  });
}

function makeEpochOpenedEvent(epoch) {
  const config = epoch.config;
  return deepFreeze({
    type: ECONOMY_CLOCK_EVENTS.EPOCH_OPENED,
    reason: epoch.reason,
    tick: epoch.startTick,
    epochIndex: epoch.index,
    resets: epoch.resets,
    economyClockVersion: config.clockVersion,
    configId: config.configId,
  });
}

/* -------------------------------------------------------------------------- */
/* Clock factory                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Create a pure deterministic economic clock. Options may override
 * `clockVersion`, `daySeconds`, `daysPerMonth`, `startTick`, `maxEvents`,
 * `maxEpochs` and an initial partial `hostState`; `tickHz` is fixed at 120.
 */
export function createEconomyClock(optionsInput = {}) {
  const options = optionsInput === undefined ? {} : optionsInput;
  inspectPlainRecord(options, 'options', ERROR_REASON.INVALID_OPTIONS);
  checkAllowedKeys(options, OPTION_KEY_SET, 'options');

  const configRaw = {};
  for (const key of CONFIG_BASE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(options, key) && options[key] !== undefined) {
      configRaw[key] = options[key];
    }
  }
  const initialConfig = createEconomyClockConfig(configRaw);

  const hasOption = (key) => Object.prototype.hasOwnProperty.call(options, key)
    && options[key] !== undefined;
  const startTick = hasOption('startTick')
    ? readNonNegativeSafeInteger(options.startTick, 'options.startTick', ERROR_REASON.INVALID_TICK)
    : 0;
  const maxEvents = hasOption('maxEvents')
    ? readPositiveSafeInteger(options.maxEvents, 'options.maxEvents', ERROR_REASON.INVALID_LIMIT)
    : ECONOMY_CLOCK_LIMITS.defaultMaxEvents;
  if (maxEvents > ECONOMY_CLOCK_LIMITS.hardMaxEvents) {
    fail(
      ERROR_REASON.INVALID_LIMIT,
      `options.maxEvents: maximum is ${ECONOMY_CLOCK_LIMITS.hardMaxEvents}`,
    );
  }
  const maxEpochs = hasOption('maxEpochs')
    ? readPositiveSafeInteger(options.maxEpochs, 'options.maxEpochs', ERROR_REASON.INVALID_LIMIT)
    : ECONOMY_CLOCK_LIMITS.defaultMaxEpochs;
  if (maxEpochs > ECONOMY_CLOCK_LIMITS.hardMaxEpochs) {
    fail(
      ERROR_REASON.INVALID_LIMIT,
      `options.maxEpochs: maximum is ${ECONOMY_CLOCK_LIMITS.hardMaxEpochs}`,
    );
  }
  const initialHostState = hasOption('hostState')
    ? normalizeHostState(DEFAULT_HOST_STATE, options.hostState, 'options.hostState')
    : DEFAULT_HOST_STATE;

  let originTick = startTick;
  let tick = startTick;
  let currentConfig = initialConfig;
  let hostState = initialHostState;
  let epochList = [makeEpochRecord(0, startTick, 0, ECONOMY_EPOCH_REASONS.INITIAL, initialConfig)];
  let eventList = [];
  let counters = createCounters();
  let disposed = false;

  function assertLive() {
    if (disposed) fail(ERROR_REASON.DISPOSED, 'Economy clock disposed');
  }

  function currentEpoch() {
    return epochList[epochList.length - 1];
  }

  function currentDate() {
    const epoch = currentEpoch();
    return buildDate(epoch.config, tick, epoch.startTick, epoch.index);
  }

  function pushEvents(newEvents) {
    if (newEvents.length === 0) return;
    for (const event of newEvents) {
      eventList.push(event);
      counters.eventsEmitted += 1;
    }
    if (eventList.length > maxEvents) {
      const excess = eventList.length - maxEvents;
      eventList.splice(0, excess);
      counters.eventsEvicted += excess;
    }
  }

  function makeResult({ attemptedTicks, appliedTicks, reasons, emitted }) {
    const epoch = currentEpoch();
    return deepFreeze({
      attemptedTicks,
      activeTicks: appliedTicks,
      suspendedTicks: attemptedTicks - appliedTicks,
      suspended: reasons.length > 0,
      suspensionReasons: freezeArray(reasons),
      tick,
      epochIndex: epoch.index,
      date: currentDate(),
      events: freezeArray(emitted),
    });
  }

  function advanceBy(countInput, gateOverride) {
    assertLive();
    let count = 1;
    if (countInput !== undefined) {
      if (typeof countInput !== 'number' || !Number.isSafeInteger(countInput) || countInput < 0) {
        fail(ERROR_REASON.INVALID_COUNT, 'count: expected a non-negative safe integer');
      }
      count = countInput;
    }
    const gate = gateOverride === undefined
      ? hostState
      : normalizeHostState(hostState, gateOverride, 'gate');
    const reasons = suspensionReasonsFor(gate);
    if (count === 0) {
      return makeResult({ attemptedTicks: 0, appliedTicks: 0, reasons, emitted: EMPTY });
    }
    if (reasons.length > 0) {
      counters.suspendedTicks += count;
      counters.suspendedByReason[reasons[0]] += count;
      return makeResult({ attemptedTicks: count, appliedTicks: 0, reasons, emitted: EMPTY });
    }
    const nextTick = tick + count;
    if (!Number.isSafeInteger(nextTick)) {
      fail(ERROR_REASON.TICK_OVERFLOW, 'tick: advance exceeds safe integer range');
    }
    const epoch = currentEpoch();
    const config = epoch.config;
    const epochStart = epoch.startTick;
    const oldElapsed = tick - epochStart;
    const newElapsed = nextTick - epochStart;
    const oldDayIndex = Math.floor(oldElapsed / config.dayTicks);
    const newDayIndex = Math.floor(newElapsed / config.dayTicks);
    const oldMonthIndex = Math.floor(oldElapsed / config.monthTicks);
    const newMonthIndex = Math.floor(newElapsed / config.monthTicks);
    const emitted = [];
    let dayCursor = oldDayIndex + 1;
    let monthCursor = oldMonthIndex + 1;
    while (dayCursor <= newDayIndex || monthCursor <= newMonthIndex) {
      const dayBoundary = dayCursor <= newDayIndex
        ? epochStart + dayCursor * config.dayTicks
        : Infinity;
      const monthBoundary = monthCursor <= newMonthIndex
        ? epochStart + monthCursor * config.monthTicks
        : Infinity;
      if (dayBoundary <= monthBoundary) {
        emitted.push(makeDayRolloverEvent(epoch, dayBoundary, dayCursor));
        counters.dayRollovers += 1;
        dayCursor += 1;
      } else {
        emitted.push(makeMonthRolloverEvent(epoch, monthBoundary, monthCursor));
        counters.monthRollovers += 1;
        monthCursor += 1;
      }
    }
    pushEvents(emitted);
    counters.activeTicks += count;
    tick = nextTick;
    return makeResult({
      attemptedTicks: count,
      appliedTicks: count,
      reasons: EMPTY,
      emitted,
    });
  }

  function step(gateOverride) {
    return advanceBy(1, gateOverride);
  }

  function advance(count = 1, gateOverride) {
    return advanceBy(count, gateOverride);
  }

  function setHostState(patchInput) {
    assertLive();
    const next = normalizeHostState(hostState, patchInput, 'hostState');
    hostState = next;
    return hostState;
  }

  function hostStateRead() {
    assertLive();
    return hostState;
  }

  function suspensionReasons() {
    assertLive();
    return freezeArray(suspensionReasonsFor(hostState));
  }

  function date() {
    assertLive();
    return currentDate();
  }

  function readModel() {
    assertLive();
    const epoch = currentEpoch();
    const reasons = suspensionReasonsFor(hostState);
    return deepFreeze({
      tick,
      epochIndex: epoch.index,
      epochStartTick: epoch.startTick,
      elapsedTicks: tick - epoch.startTick,
      epoch,
      economyClockVersion: epoch.config.clockVersion,
      configId: epoch.config.configId,
      config: epoch.config,
      date: currentDate(),
      suspended: reasons.length > 0,
      suspensionReasons: freezeArray(reasons),
      hostState,
    });
  }

  function epochHistory() {
    assertLive();
    return freezeArray(epochList);
  }

  function events(limitInput) {
    assertLive();
    if (limitInput === undefined) return freezeArray(eventList);
    const limit = readNonNegativeSafeInteger(limitInput, 'limit', ERROR_REASON.INVALID_COUNT);
    if (limit === 0) return EMPTY;
    if (limit >= eventList.length) return freezeArray(eventList);
    return freezeArray(eventList.slice(eventList.length - limit));
  }

  function openEpoch(optionsEpoch = {}) {
    assertLive();
    const input = optionsEpoch === undefined ? {} : optionsEpoch;
    inspectPlainRecord(input, 'openEpoch options', ERROR_REASON.INVALID_OPTIONS);
    checkAllowedKeys(input, new Set(['reason']), 'openEpoch options');
    let reason = ECONOMY_OPEN_EPOCH_REASONS.SESSION_RETURN;
    if (Object.prototype.hasOwnProperty.call(input, 'reason') && input.reason !== undefined) {
      if (typeof input.reason !== 'string' || !OPEN_EPOCH_REASON_SET.has(input.reason)) {
        fail(
          ERROR_REASON.INVALID_EPOCH_REASON,
          'openEpoch.reason: expected SESSION_RETURN or EXPLICIT_RESET',
        );
      }
      reason = input.reason;
    }
    if (epochList.length >= maxEpochs) {
      fail(
        ERROR_REASON.EPOCH_HISTORY_LIMIT,
        `epoch history capacity ${maxEpochs} reached`,
      );
    }
    const previousEpoch = currentEpoch();
    const resets = previousEpoch.resets
      + (reason === ECONOMY_EPOCH_REASONS.EXPLICIT_RESET ? 1 : 0);
    const epoch = makeEpochRecord(epochList.length, tick, resets, reason, currentConfig);
    epochList.push(epoch);
    if (reason === ECONOMY_EPOCH_REASONS.EXPLICIT_RESET) counters.explicitResets += 1;
    counters.epochsOpened += 1;
    const event = makeEpochOpenedEvent(epoch);
    pushEvents([event]);
    return deepFreeze({
      epoch,
      previousEpoch,
      event,
      tick,
      epochCount: epochList.length,
      date: currentDate(),
    });
  }

  function reconfigure(configInput) {
    assertLive();
    const input = configInput === undefined ? {} : configInput;
    inspectPlainRecord(input, 'reconfigure config', ERROR_REASON.INVALID_CONFIG);
    checkAllowedKeys(input, new Set(CONFIG_BASE_KEYS), 'reconfigure config');
    const raw = {
      clockVersion: currentConfig.clockVersion,
      tickHz: currentConfig.tickHz,
      daySeconds: currentConfig.daySeconds,
      daysPerMonth: currentConfig.daysPerMonth,
    };
    for (const key of CONFIG_BASE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined) {
        raw[key] = input[key];
      }
    }
    const nextConfig = createEconomyClockConfig(raw);
    if (configsEqual(nextConfig, currentConfig)) {
      fail(ERROR_REASON.CONFIG_UNCHANGED, 'reconfigure config: clock configuration is unchanged');
    }
    if (epochList.length >= maxEpochs) {
      fail(
        ERROR_REASON.EPOCH_HISTORY_LIMIT,
        `epoch history capacity ${maxEpochs} reached`,
      );
    }
    const previousEpoch = currentEpoch();
    const epoch = makeEpochRecord(
      epochList.length,
      tick,
      previousEpoch.resets,
      ECONOMY_EPOCH_REASONS.CLOCK_CONFIG_CHANGE,
      nextConfig,
    );
    currentConfig = nextConfig;
    epochList.push(epoch);
    counters.epochsOpened += 1;
    const event = makeEpochOpenedEvent(epoch);
    pushEvents([event]);
    return deepFreeze({
      epoch,
      previousEpoch,
      event,
      tick,
      epochCount: epochList.length,
      config: nextConfig,
      date: currentDate(),
    });
  }

  function reset(optionsReset = {}) {
    assertLive();
    const input = optionsReset === undefined ? {} : optionsReset;
    inspectPlainRecord(input, 'reset options', ERROR_REASON.INVALID_OPTIONS);
    checkAllowedKeys(input, new Set(['tick']), 'reset options');
    let start = 0;
    if (Object.prototype.hasOwnProperty.call(input, 'tick') && input.tick !== undefined) {
      start = readNonNegativeSafeInteger(input.tick, 'reset.tick', ERROR_REASON.INVALID_TICK);
    }
    const clearedEpochs = epochList.length;
    const clearedEvents = eventList.length;
    originTick = start;
    tick = start;
    hostState = DEFAULT_HOST_STATE;
    currentConfig = initialConfig;
    epochList = [makeEpochRecord(0, start, 0, ECONOMY_EPOCH_REASONS.INITIAL, initialConfig)];
    eventList = [];
    counters = createCounters();
    return deepFreeze({
      fullReset: true,
      tick: start,
      epoch: epochList[0],
      config: currentConfig,
      clearedEpochs,
      clearedEvents,
    });
  }

  function freezeCounters() {
    const copy = cloneCounters(counters);
    copy.suspendedByReason = deepFreeze(copy.suspendedByReason);
    return deepFreeze(copy);
  }

  function snapshot() {
    assertLive();
    const epoch = currentEpoch();
    return deepFreeze({
      version: ECONOMY_CLOCK_VERSION,
      schemaVersion: ECONOMY_CLOCK_SCHEMA_VERSION,
      units: ECONOMY_CLOCK_UNITS,
      originTick,
      tick,
      hostState,
      config: currentConfig,
      epoch,
      epochs: freezeArray(epochList),
      events: freezeArray(eventList),
      counters: freezeCounters(),
    });
  }

  function isFreshState() {
    return epochList.length === 1
      && epochList[0].index === 0
      && epochList[0].reason === ECONOMY_EPOCH_REASONS.INITIAL
      && epochList[0].resets === 0
      && eventList.length === 0
      && counters.activeTicks === 0
      && counters.suspendedTicks === 0
      && counters.dayRollovers === 0
      && counters.monthRollovers === 0
      && counters.epochsOpened === 0
      && counters.explicitResets === 0
      && counters.eventsEmitted === 0
      && counters.eventsEvicted === 0
      && SUSPENDED_BY_REASON_KEYS.every((reason) => counters.suspendedByReason[reason] === 0);
  }

  function validateSnapshotEvent(rawEvent, path, epochs, snapshotTick) {
    inspectPlainRecord(rawEvent, path, ERROR_REASON.EVENT_INVALID);
    if (!Object.prototype.hasOwnProperty.call(rawEvent, 'type')) {
      fail(ERROR_REASON.EVENT_INVALID, `${path}.type: is required`);
    }
    const type = rawEvent.type;
    if (typeof type !== 'string' || !EVENT_TYPE_SET.has(type)) {
      fail(ERROR_REASON.EVENT_INVALID, `${path}.type: unknown event type`);
    }
    if (type === ECONOMY_CLOCK_EVENTS.EPOCH_OPENED) {
      checkAllowedKeys(rawEvent, EPOCH_EVENT_KEY_SET, path);
      requireFields(rawEvent, EPOCH_EVENT_KEYS, path, ERROR_REASON.EVENT_INVALID);
      const eventTick = readNonNegativeSafeInteger(rawEvent.tick, `${path}.tick`, ERROR_REASON.EVENT_INVALID);
      const epochIndex = readNonNegativeSafeInteger(
        rawEvent.epochIndex,
        `${path}.epochIndex`,
        ERROR_REASON.EVENT_INVALID,
      );
      const resets = readNonNegativeSafeInteger(rawEvent.resets, `${path}.resets`, ERROR_REASON.EVENT_INVALID);
      const epoch = epochs[epochIndex];
      if (!epoch) fail(ERROR_REASON.EVENT_INVALID, `${path}.epochIndex: unknown epoch`);
      if (rawEvent.reason !== epoch.reason
        || eventTick !== epoch.startTick
        || epochIndex !== epoch.index
        || resets !== epoch.resets) {
        fail(ERROR_REASON.EVENT_INVALID, `${path}: does not match epoch record`);
      }
      if (typeof rawEvent.economyClockVersion !== 'string'
        || rawEvent.economyClockVersion !== epoch.economyClockVersion
        || rawEvent.configId !== epoch.configId) {
        fail(ERROR_REASON.EVENT_INVALID, `${path}: clock identity does not match epoch`);
      }
      return deepFreeze({
        type,
        reason: rawEvent.reason,
        tick: eventTick,
        epochIndex,
        resets,
        economyClockVersion: rawEvent.economyClockVersion,
        configId: rawEvent.configId,
      });
    }
    checkAllowedKeys(rawEvent, ROLLOVER_EVENT_KEY_SET, path);
    requireFields(rawEvent, ROLLOVER_EVENT_KEYS, path, ERROR_REASON.EVENT_INVALID);
    if (rawEvent.reason !== ECONOMY_ROLLOVER_REASONS.TICKS_ELAPSED) {
      fail(ERROR_REASON.EVENT_INVALID, `${path}.reason: expected TICKS_ELAPSED`);
    }
    const eventTick = readNonNegativeSafeInteger(rawEvent.tick, `${path}.tick`, ERROR_REASON.EVENT_INVALID);
    const epochIndex = readNonNegativeSafeInteger(
      rawEvent.epochIndex,
      `${path}.epochIndex`,
      ERROR_REASON.EVENT_INVALID,
    );
    const epoch = epochs[epochIndex];
    if (!epoch) fail(ERROR_REASON.EVENT_INVALID, `${path}.epochIndex: unknown epoch`);
    const nextEpoch = epochs[epochIndex + 1];
    if (eventTick < epoch.startTick || eventTick > snapshotTick) {
      fail(ERROR_REASON.EVENT_INVALID, `${path}.tick: outside epoch range`);
    }
    if (nextEpoch && eventTick > nextEpoch.startTick) {
      fail(ERROR_REASON.EVENT_INVALID, `${path}.tick: after epoch end`);
    }
    if (rawEvent.economyClockVersion !== epoch.economyClockVersion
      || rawEvent.configId !== epoch.configId) {
      fail(ERROR_REASON.EVENT_INVALID, `${path}: clock identity does not match epoch`);
    }
    const config = epoch.config;
    const elapsed = eventTick - epoch.startTick;
    const dayIndex = readNonNegativeSafeInteger(
      rawEvent.dayIndex,
      `${path}.dayIndex`,
      ERROR_REASON.EVENT_INVALID,
    );
    const monthIndex = readNonNegativeSafeInteger(
      rawEvent.monthIndex,
      `${path}.monthIndex`,
      ERROR_REASON.EVENT_INVALID,
    );
    const day = readPositiveSafeInteger(rawEvent.day, `${path}.day`, ERROR_REASON.EVENT_INVALID);
    const month = readPositiveSafeInteger(rawEvent.month, `${path}.month`, ERROR_REASON.EVENT_INVALID);
    const dayNumber = readPositiveSafeInteger(
      rawEvent.dayNumber,
      `${path}.dayNumber`,
      ERROR_REASON.EVENT_INVALID,
    );
    const monthNumber = readPositiveSafeInteger(
      rawEvent.monthNumber,
      `${path}.monthNumber`,
      ERROR_REASON.EVENT_INVALID,
    );
    if (type === ECONOMY_CLOCK_EVENTS.DAY_ROLLOVER) {
      if (elapsed <= 0 || elapsed % config.dayTicks !== 0) {
        fail(ERROR_REASON.EVENT_INVALID, `${path}.tick: not on a day boundary`);
      }
      if (dayIndex !== elapsed / config.dayTicks) {
        fail(ERROR_REASON.EVENT_INVALID, `${path}.dayIndex: mismatch`);
      }
      if (monthIndex !== Math.floor(dayIndex / config.daysPerMonth)) {
        fail(ERROR_REASON.EVENT_INVALID, `${path}.monthIndex: mismatch`);
      }
      if (day !== (dayIndex % config.daysPerMonth) + 1
        || month !== monthIndex + 1
        || dayNumber !== dayIndex + 1
        || monthNumber !== monthIndex + 1) {
        fail(ERROR_REASON.EVENT_INVALID, `${path}: calendar fields mismatch`);
      }
    } else {
      if (elapsed <= 0 || elapsed % config.monthTicks !== 0) {
        fail(ERROR_REASON.EVENT_INVALID, `${path}.tick: not on a month boundary`);
      }
      if (monthIndex !== elapsed / config.monthTicks) {
        fail(ERROR_REASON.EVENT_INVALID, `${path}.monthIndex: mismatch`);
      }
      if (dayIndex !== monthIndex * config.daysPerMonth
        || day !== 1
        || month !== monthIndex + 1
        || dayNumber !== dayIndex + 1
        || monthNumber !== monthIndex + 1) {
        fail(ERROR_REASON.EVENT_INVALID, `${path}: calendar fields mismatch`);
      }
    }
    return deepFreeze({
      type,
      reason: rawEvent.reason,
      tick: eventTick,
      epochIndex,
      economyClockVersion: rawEvent.economyClockVersion,
      configId: rawEvent.configId,
      dayIndex,
      monthIndex,
      day,
      month,
      dayNumber,
      monthNumber,
    });
  }

  function restore(snapshotInput) {
    assertLive();
    if (!isFreshState()) {
      fail(ERROR_REASON.RESTORE_NOT_EMPTY, 'restore: economy clock is not fresh');
    }
    inspectPlainRecord(snapshotInput, 'snapshot', ERROR_REASON.INVALID_SNAPSHOT);
    checkAllowedKeys(snapshotInput, SNAPSHOT_KEY_SET, 'snapshot');
    requireFields(snapshotInput, SNAPSHOT_KEYS, 'snapshot', ERROR_REASON.INVALID_SNAPSHOT);
    if (snapshotInput.version !== ECONOMY_CLOCK_VERSION
      || snapshotInput.schemaVersion !== ECONOMY_CLOCK_SCHEMA_VERSION
      || snapshotInput.units !== ECONOMY_CLOCK_UNITS) {
      fail(ERROR_REASON.SNAPSHOT_VERSION, 'snapshot: unsupported version or units');
    }
    const nextOrigin = readNonNegativeSafeInteger(
      snapshotInput.originTick,
      'snapshot.originTick',
      ERROR_REASON.INVALID_SNAPSHOT,
    );
    const nextTick = readNonNegativeSafeInteger(
      snapshotInput.tick,
      'snapshot.tick',
      ERROR_REASON.INVALID_SNAPSHOT,
    );
    if (nextTick < nextOrigin) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.tick: precedes originTick');
    }
    const nextHostState = readFullHostState(snapshotInput.hostState, 'snapshot.hostState');
    const topConfig = snapshotConfig(snapshotInput.config, 'snapshot.config');

    const rawEpochs = snapshotInput.epochs;
    if (!Array.isArray(rawEpochs) || rawEpochs.length === 0) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.epochs: expected a non-empty array');
    }
    if (rawEpochs.length > maxEpochs) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.epochs: exceeds capacity ${maxEpochs}`);
    }
    const nextEpochs = [];
    for (let index = 0; index < rawEpochs.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(rawEpochs, index)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.epochs[${index}]: sparse array`);
      }
      const rawEpoch = rawEpochs[index];
      const path = `snapshot.epochs[${index}]`;
      inspectPlainRecord(rawEpoch, path, ERROR_REASON.EPOCH_INVALID);
      checkAllowedKeys(rawEpoch, EPOCH_KEY_SET, path);
      requireFields(rawEpoch, EPOCH_KEYS, path, ERROR_REASON.EPOCH_INVALID);
      if (rawEpoch.index !== index) {
        fail(ERROR_REASON.EPOCH_INVALID, `${path}.index: expected ${index}`);
      }
      const epochStart = readNonNegativeSafeInteger(
        rawEpoch.startTick,
        `${path}.startTick`,
        ERROR_REASON.EPOCH_INVALID,
      );
      const resets = readNonNegativeSafeInteger(
        rawEpoch.resets,
        `${path}.resets`,
        ERROR_REASON.EPOCH_INVALID,
      );
      if (typeof rawEpoch.reason !== 'string' || !EPOCH_REASON_SET.has(rawEpoch.reason)) {
        fail(ERROR_REASON.EPOCH_INVALID, `${path}.reason: unknown epoch reason`);
      }
      const config = snapshotConfig(rawEpoch.config, `${path}.config`);
      if (rawEpoch.economyClockVersion !== config.clockVersion
        || rawEpoch.configId !== config.configId) {
        fail(ERROR_REASON.EPOCH_INVALID, `${path}: clock identity mismatch`);
      }
      if (index === 0) {
        if (rawEpoch.reason !== ECONOMY_EPOCH_REASONS.INITIAL) {
          fail(ERROR_REASON.EPOCH_INVALID, `${path}.reason: first epoch must be INITIAL`);
        }
        if (epochStart !== nextOrigin || resets !== 0) {
          fail(ERROR_REASON.EPOCH_INVALID, `${path}: initial epoch origin/resets mismatch`);
        }
      } else {
        if (rawEpoch.reason === ECONOMY_EPOCH_REASONS.INITIAL) {
          fail(ERROR_REASON.EPOCH_INVALID, `${path}.reason: INITIAL is only valid for epoch 0`);
        }
        const previous = nextEpochs[index - 1];
        if (epochStart < previous.startTick || epochStart > nextTick) {
          fail(ERROR_REASON.EPOCH_INVALID, `${path}.startTick: out of order or after tick`);
        }
        const expectedResets = previous.resets
          + (rawEpoch.reason === ECONOMY_EPOCH_REASONS.EXPLICIT_RESET ? 1 : 0);
        if (resets !== expectedResets) {
          fail(ERROR_REASON.EPOCH_INVALID, `${path}.resets: mismatch`);
        }
        const configChanged = rawEpoch.reason === ECONOMY_EPOCH_REASONS.CLOCK_CONFIG_CHANGE;
        const sameIdentity = config.configId === previous.config.configId;
        if (configChanged ? sameIdentity : !sameIdentity) {
          fail(ERROR_REASON.EPOCH_INVALID, `${path}: config transition mismatch`);
        }
      }
      if (epochStart > nextTick) {
        fail(ERROR_REASON.EPOCH_INVALID, `${path}.startTick: after current tick`);
      }
      nextEpochs.push(makeEpochRecord(
        index,
        epochStart,
        resets,
        rawEpoch.reason,
        config,
      ));
    }
    const lastEpoch = nextEpochs[nextEpochs.length - 1];
    if (!configsEqual(topConfig, lastEpoch.config)) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.config: does not match current epoch');
    }
    if (Object.prototype.hasOwnProperty.call(snapshotInput, 'epoch')) {
      const rawEpoch = snapshotInput.epoch;
      inspectPlainRecord(rawEpoch, 'snapshot.epoch', ERROR_REASON.INVALID_SNAPSHOT);
      checkAllowedKeys(rawEpoch, EPOCH_KEY_SET, 'snapshot.epoch');
      requireFields(rawEpoch, EPOCH_KEYS, 'snapshot.epoch', ERROR_REASON.INVALID_SNAPSHOT);
      if (rawEpoch.index !== lastEpoch.index
        || rawEpoch.startTick !== lastEpoch.startTick
        || rawEpoch.resets !== lastEpoch.resets
        || rawEpoch.reason !== lastEpoch.reason
        || rawEpoch.economyClockVersion !== lastEpoch.economyClockVersion
        || rawEpoch.configId !== lastEpoch.configId
        || !configsEqual(snapshotConfig(rawEpoch.config, 'snapshot.epoch.config'), lastEpoch.config)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.epoch: does not match last epoch');
      }
    }

    const rawEvents = snapshotInput.events;
    if (!Array.isArray(rawEvents)) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.events: expected an array');
    }
    if (rawEvents.length > maxEvents) {
      fail(ERROR_REASON.EVENT_INVALID, `snapshot.events: exceeds capacity ${maxEvents}`);
    }
    const nextEvents = [];
    let previousEventTick = -1;
    for (let index = 0; index < rawEvents.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(rawEvents, index)) {
        fail(ERROR_REASON.EVENT_INVALID, `snapshot.events[${index}]: sparse array`);
      }
      const event = validateSnapshotEvent(
        rawEvents[index],
        `snapshot.events[${index}]`,
        nextEpochs,
        nextTick,
      );
      if (event.tick < previousEventTick) {
        fail(ERROR_REASON.EVENT_INVALID, `snapshot.events[${index}]: ticks must be non-decreasing`);
      }
      previousEventTick = event.tick;
      nextEvents.push(event);
    }

    const rawCounters = snapshotInput.counters;
    inspectPlainRecord(rawCounters, 'snapshot.counters', ERROR_REASON.COUNTER_INVALID);
    checkAllowedKeys(rawCounters, new Set([...COUNTER_KEYS, 'suspendedByReason']), 'snapshot.counters');
    requireFields(rawCounters, [...COUNTER_KEYS, 'suspendedByReason'], 'snapshot.counters', ERROR_REASON.COUNTER_INVALID);
    const nextCounters = createCounters();
    for (const key of COUNTER_KEYS) {
      nextCounters[key] = readNonNegativeSafeInteger(
        rawCounters[key],
        `snapshot.counters.${key}`,
        ERROR_REASON.COUNTER_INVALID,
      );
    }
    const rawSuspendedByReason = rawCounters.suspendedByReason;
    inspectPlainRecord(rawSuspendedByReason, 'snapshot.counters.suspendedByReason', ERROR_REASON.COUNTER_INVALID);
    checkAllowedKeys(
      rawSuspendedByReason,
      new Set(SUSPENDED_BY_REASON_KEYS),
      'snapshot.counters.suspendedByReason',
    );
    requireFields(
      rawSuspendedByReason,
      SUSPENDED_BY_REASON_KEYS,
      'snapshot.counters.suspendedByReason',
      ERROR_REASON.COUNTER_INVALID,
    );
    let suspendedSum = 0;
    for (const reason of SUSPENDED_BY_REASON_KEYS) {
      const value = readNonNegativeSafeInteger(
        rawSuspendedByReason[reason],
        `snapshot.counters.suspendedByReason.${reason}`,
        ERROR_REASON.COUNTER_INVALID,
      );
      nextCounters.suspendedByReason[reason] = value;
      suspendedSum += value;
    }
    if (suspendedSum !== nextCounters.suspendedTicks) {
      fail(ERROR_REASON.COUNTER_INVALID, 'snapshot.counters.suspendedByReason: sum mismatch');
    }
    if (nextTick !== nextOrigin + nextCounters.activeTicks) {
      fail(ERROR_REASON.COUNTER_INVALID, 'snapshot.counters.activeTicks: tick mismatch');
    }
    if (nextCounters.epochsOpened !== nextEpochs.length - 1) {
      fail(ERROR_REASON.COUNTER_INVALID, 'snapshot.counters.epochsOpened: epoch count mismatch');
    }
    if (nextCounters.explicitResets !== lastEpoch.resets) {
      fail(ERROR_REASON.COUNTER_INVALID, 'snapshot.counters.explicitResets: reset count mismatch');
    }
    if (nextCounters.eventsEmitted !== nextEvents.length + nextCounters.eventsEvicted) {
      fail(ERROR_REASON.COUNTER_INVALID, 'snapshot.counters.eventsEmitted: event count mismatch');
    }
    const dayEvents = nextEvents.filter((event) => event.type === ECONOMY_CLOCK_EVENTS.DAY_ROLLOVER).length;
    const monthEvents = nextEvents.filter((event) => event.type === ECONOMY_CLOCK_EVENTS.MONTH_ROLLOVER).length;
    const epochEvents = nextEvents.filter((event) => event.type === ECONOMY_CLOCK_EVENTS.EPOCH_OPENED).length;
    if (dayEvents > nextCounters.dayRollovers
      || monthEvents > nextCounters.monthRollovers
      || epochEvents > nextCounters.epochsOpened) {
      fail(ERROR_REASON.COUNTER_INVALID, 'snapshot.counters: rollover counters below stored events');
    }

    originTick = nextOrigin;
    tick = nextTick;
    hostState = nextHostState;
    currentConfig = lastEpoch.config;
    epochList = nextEpochs;
    eventList = nextEvents;
    counters = nextCounters;
    return deepFreeze({
      restored: true,
      tick: nextTick,
      epochIndex: lastEpoch.index,
      epochCount: nextEpochs.length,
      eventCount: nextEvents.length,
      configId: currentConfig.configId,
    });
  }

  function stats() {
    assertLive();
    const epoch = currentEpoch();
    const reasons = suspensionReasonsFor(hostState);
    const copy = cloneCounters(counters);
    return deepFreeze({
      version: ECONOMY_CLOCK_VERSION,
      schemaVersion: ECONOMY_CLOCK_SCHEMA_VERSION,
      units: ECONOMY_CLOCK_UNITS,
      tick,
      originTick,
      epochIndex: epoch.index,
      epochHistoryCount: epochList.length,
      epochCapacity: maxEpochs,
      eventCount: eventList.length,
      eventCapacity: maxEvents,
      economyClockVersion: epoch.config.clockVersion,
      configId: epoch.config.configId,
      activeTicks: copy.activeTicks,
      suspendedTicks: copy.suspendedTicks,
      suspendedByReason: copy.suspendedByReason,
      dayRollovers: copy.dayRollovers,
      monthRollovers: copy.monthRollovers,
      epochsOpened: copy.epochsOpened,
      explicitResets: copy.explicitResets,
      eventsEmitted: copy.eventsEmitted,
      eventsEvicted: copy.eventsEvicted,
      suspended: reasons.length > 0,
      suspensionReasons: freezeArray(reasons),
    });
  }

  function dispose() {
    if (!disposed) disposed = true;
    return deepFreeze({ disposed: true });
  }

  return {
    get tick() { return tick; },
    get originTick() { return originTick; },
    get epoch() { return currentEpoch(); },
    get epochIndex() { return currentEpoch().index; },
    get config() { return currentConfig; },
    get disposed() { return disposed; },
    get suspended() {
      return !disposed && suspensionReasonsFor(hostState).length > 0;
    },
    step,
    advance,
    setHostState,
    hostState: hostStateRead,
    suspensionReasons,
    date,
    readModel,
    epochHistory,
    events,
    openEpoch,
    reconfigure,
    reset,
    snapshot,
    restore,
    stats,
    dispose,
  };
}
