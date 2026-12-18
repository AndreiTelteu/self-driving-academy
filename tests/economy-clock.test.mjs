/**
 * Deterministic tests for PBI 322: simulated economic clock, 1,200 s / 30-day
 * calendar, exact 120 Hz day/month rollovers, closed events and suspension
 * gates, offline/reload non-crediting, reporting epochs and explicit full
 * reset, bounded history, verified snapshots and pure read models.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_ECONOMY_CLOCK_CONFIG,
  ECONOMY_CLOCK_DEFAULTS,
  ECONOMY_CLOCK_ERROR_REASONS,
  ECONOMY_CLOCK_EVENTS,
  ECONOMY_CLOCK_LIMITS,
  ECONOMY_CLOCK_MODEL_VERSION,
  ECONOMY_CLOCK_SCHEMA_VERSION,
  ECONOMY_CLOCK_TICK_HZ,
  ECONOMY_CLOCK_UNITS,
  ECONOMY_CLOCK_VERSION,
  ECONOMY_DAY_SECONDS,
  ECONOMY_DAY_TICKS,
  ECONOMY_DAYS_PER_MONTH,
  ECONOMY_EPOCH_REASONS,
  ECONOMY_MONTH_SECONDS,
  ECONOMY_MONTH_TICKS,
  ECONOMY_OPEN_EPOCH_REASONS,
  ECONOMY_PROJECTION_MIN_EXPOSURE_SECONDS,
  ECONOMY_PROJECTION_MIN_EXPOSURE_TICKS,
  ECONOMY_ROLLOVER_REASONS,
  ECONOMY_SUSPENSION_REASONS,
  ECONOMY_SUSPENSION_REASON_LIST,
  EconomyClockError,
  createEconomyClock,
  createEconomyClockConfig,
  economyDateAtTick,
  economyDayPeriodAtTick,
  economyMonthPeriodAtTick,
  economyNextMonthStartTick,
  economySecondsForTicks,
  economyTicksForSeconds,
} from '../src/sim/economy-clock.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
  createFixture,
} from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Test helpers                                                               */
/* -------------------------------------------------------------------------- */

function expectClockError(fn, reason, includes) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof EconomyClockError, `expected EconomyClockError, got ${caught}`);
  assert.equal(caught.reason, reason, caught.message);
  assert.ok(Object.values(ECONOMY_CLOCK_ERROR_REASONS).includes(caught.reason));
  if (includes !== undefined) assert.ok(caught.message.includes(includes), caught.message);
  return caught;
}

function readSource(relativePath) {
  return readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');
}

function allGatesPatch() {
  return {
    paused: false,
    focused: true,
    visible: true,
    offline: false,
    panelPaused: false,
  };
}

/* -------------------------------------------------------------------------- */
/* Configuration and conversions                                              */
/* -------------------------------------------------------------------------- */

test('economy clock exposes fixed 120 Hz calendar constants and exact conversions', () => {
  assert.equal(ECONOMY_CLOCK_TICK_HZ, 120);
  assert.equal(ECONOMY_DAY_SECONDS, 1200);
  assert.equal(ECONOMY_DAY_TICKS, 144_000);
  assert.equal(ECONOMY_DAYS_PER_MONTH, 30);
  assert.equal(ECONOMY_MONTH_SECONDS, 36_000);
  assert.equal(ECONOMY_MONTH_TICKS, 4_320_000);
  assert.equal(ECONOMY_DAY_TICKS, 1200 * 120);
  assert.equal(ECONOMY_MONTH_TICKS, 30 * ECONOMY_DAY_TICKS);
  assert.equal(ECONOMY_PROJECTION_MIN_EXPOSURE_SECONDS, 300);
  assert.equal(ECONOMY_PROJECTION_MIN_EXPOSURE_TICKS, 36_000);
  assert.equal(ECONOMY_CLOCK_VERSION, '322-economy-clock-v1');
  assert.equal(ECONOMY_CLOCK_SCHEMA_VERSION, 1);
  assert.equal(ECONOMY_CLOCK_UNITS, 'SI');
  assert.equal(ECONOMY_CLOCK_MODEL_VERSION, 'economy-clock-v1');
  assert.equal(ECONOMY_CLOCK_DEFAULTS.daySeconds, 1200);
  assert.equal(ECONOMY_CLOCK_DEFAULTS.daysPerMonth, 30);
  assert.equal(ECONOMY_CLOCK_DEFAULTS.maxEvents, 4096);
  assert.equal(ECONOMY_CLOCK_DEFAULTS.maxEpochs, 1024);
  assert.ok(ECONOMY_CLOCK_LIMITS.defaultMaxEvents <= ECONOMY_CLOCK_LIMITS.hardMaxEvents);

  assert.ok(Object.isFrozen(DEFAULT_ECONOMY_CLOCK_CONFIG));
  assert.deepEqual(DEFAULT_ECONOMY_CLOCK_CONFIG, {
    clockVersion: 'economy-clock-v1',
    tickHz: 120,
    daySeconds: 1200,
    daysPerMonth: 30,
    dayTicks: 144_000,
    monthTicks: 4_320_000,
    configId: 'economy-clock-v1:120hz:1200s:30d',
  });
  assert.equal(createEconomyClockConfig().configId, DEFAULT_ECONOMY_CLOCK_CONFIG.configId);
  assert.deepEqual(createEconomyClockConfig(DEFAULT_ECONOMY_CLOCK_CONFIG), DEFAULT_ECONOMY_CLOCK_CONFIG);

  const custom = createEconomyClockConfig({
    clockVersion: 'economy-clock-v2',
    daySeconds: 60,
    daysPerMonth: 10,
  });
  assert.equal(custom.dayTicks, 7200);
  assert.equal(custom.monthTicks, 72_000);
  assert.equal(custom.configId, 'economy-clock-v2:120hz:60s:10d');
  assert.ok(Object.isFrozen(custom));

  expectClockError(
    () => createEconomyClockConfig({ tickHz: 60 }),
    ECONOMY_CLOCK_ERROR_REASONS.UNSUPPORTED_TICK_RATE,
  );
  expectClockError(
    () => createEconomyClockConfig({ daySeconds: 0 }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_DAY_SECONDS,
  );
  expectClockError(
    () => createEconomyClockConfig({ daySeconds: 1200.5 }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_DAY_SECONDS,
  );
  expectClockError(
    () => createEconomyClockConfig({ daySeconds: ECONOMY_CLOCK_LIMITS.maxDaySeconds + 1 }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_DAY_SECONDS,
  );
  expectClockError(
    () => createEconomyClockConfig({ daysPerMonth: 0 }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_DAYS_PER_MONTH,
  );
  expectClockError(
    () => createEconomyClockConfig({ daysPerMonth: ECONOMY_CLOCK_LIMITS.maxDaysPerMonth + 1 }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_DAYS_PER_MONTH,
  );
  expectClockError(
    () => createEconomyClockConfig({ clockVersion: '' }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_CLOCK_VERSION,
  );
  expectClockError(
    () => createEconomyClockConfig({ clockVersion: 'bad\u0001version' }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_CLOCK_VERSION,
  );
  expectClockError(
    () => createEconomyClockConfig({ dayTicks: 1 }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_CONFIG,
  );
  expectClockError(
    () => createEconomyClockConfig({ unexpected: true }),
    ECONOMY_CLOCK_ERROR_REASONS.UNKNOWN_FIELD,
  );

  assert.equal(economyTicksForSeconds(0), 0);
  assert.equal(economyTicksForSeconds(300), 36_000);
  assert.equal(economyTicksForSeconds(ECONOMY_DAY_SECONDS), ECONOMY_DAY_TICKS);
  assert.equal(economyTicksForSeconds(ECONOMY_MONTH_SECONDS), ECONOMY_MONTH_TICKS);
  assert.equal(economySecondsForTicks(36_000), 300);
  assert.equal(economySecondsForTicks(ECONOMY_MONTH_TICKS), ECONOMY_MONTH_SECONDS);
  expectClockError(() => economyTicksForSeconds(-1), ECONOMY_CLOCK_ERROR_REASONS.INVALID_SECONDS);
  expectClockError(() => economyTicksForSeconds(NaN), ECONOMY_CLOCK_ERROR_REASONS.INVALID_SECONDS);
  expectClockError(
    () => economyTicksForSeconds(Infinity),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_SECONDS,
  );
  expectClockError(() => economyTicksForSeconds(1 / 7), ECONOMY_CLOCK_ERROR_REASONS.INVALID_SECONDS);
  expectClockError(() => economySecondsForTicks(-1), ECONOMY_CLOCK_ERROR_REASONS.INVALID_TICKS);
  expectClockError(() => economySecondsForTicks(1.5), ECONOMY_CLOCK_ERROR_REASONS.INVALID_TICKS);
});

/* -------------------------------------------------------------------------- */
/* Initial read model                                                         */
/* -------------------------------------------------------------------------- */

test('fresh clock read model starts at tick 0 day 1 month 1 without calendar globals', () => {
  const clock = createEconomyClock();
  assert.equal(clock.tick, 0);
  assert.equal(clock.originTick, 0);
  assert.equal(clock.epochIndex, 0);
  assert.equal(clock.disposed, false);
  assert.equal(clock.suspended, false);
  assert.equal(clock.config.configId, DEFAULT_ECONOMY_CLOCK_CONFIG.configId);
  const initialEpoch = {
    index: 0,
    startTick: 0,
    resets: 0,
    reason: ECONOMY_EPOCH_REASONS.INITIAL,
    economyClockVersion: 'economy-clock-v1',
    configId: 'economy-clock-v1:120hz:1200s:30d',
    config: DEFAULT_ECONOMY_CLOCK_CONFIG,
  };
  assert.deepEqual(canonicalClone(clock.epoch), canonicalClone(initialEpoch));
  assert.ok(Object.isFrozen(clock.epoch));
  assert.ok(Object.isFrozen(clock.epoch.config));

  const date = clock.date();
  assert.deepEqual(canonicalClone(date), canonicalClone({
    tick: 0,
    epochIndex: 0,
    epochStartTick: 0,
    elapsedTicks: 0,
    economyClockVersion: 'economy-clock-v1',
    configId: 'economy-clock-v1:120hz:1200s:30d',
    dayIndex: 0,
    monthIndex: 0,
    day: 1,
    month: 1,
    dayOfMonth: 1,
    dayNumber: 1,
    monthNumber: 1,
    tickInDay: 0,
    tickInMonth: 0,
    dayStartTick: 0,
    dayEndTick: 144_000,
    monthStartTick: 0,
    monthEndTick: 4_320_000,
    secondOfDay: 0,
    secondsIntoDay: 0,
  }));
  assertCanonicalEqual(clock.date(), economyDateAtTick(0));
  assert.ok(Object.isFrozen(date));

  const model = clock.readModel();
  assert.equal(model.tick, 0);
  assert.equal(model.epochIndex, 0);
  assert.equal(model.epochStartTick, 0);
  assert.equal(model.elapsedTicks, 0);
  assert.equal(model.economyClockVersion, 'economy-clock-v1');
  assert.equal(model.configId, DEFAULT_ECONOMY_CLOCK_CONFIG.configId);
  assert.deepEqual(canonicalClone(model.date), canonicalClone(date));
  assert.equal(model.suspended, false);
  assert.deepEqual(canonicalClone(model.suspensionReasons), []);
  assert.deepEqual(canonicalClone(model.hostState), {
    paused: false,
    focused: true,
    visible: true,
    offline: false,
    panelPaused: false,
  });
  assert.ok(Object.isFrozen(model));

  assert.equal(clock.epochHistory().length, 1);
  assert.deepEqual(canonicalClone(clock.epochHistory()[0]), canonicalClone(initialEpoch));
  assert.ok(Object.isFrozen(clock.epochHistory()));
  assert.equal(clock.events().length, 0);
  const initialStats = clock.stats();
  assert.equal(initialStats.activeTicks, 0);
  assert.equal(initialStats.suspendedTicks, 0);
  assert.equal(initialStats.dayRollovers, 0);
  assert.equal(initialStats.monthRollovers, 0);
  assert.equal(initialStats.epochsOpened, 0);
  assert.equal(initialStats.explicitResets, 0);
  assert.equal(initialStats.epochCapacity, 1024);
  assert.equal(initialStats.eventCapacity, 4096);
  assert.deepEqual(canonicalClone(initialStats.suspensionReasons), []);

  const offsetClock = createEconomyClock({ startTick: 500 });
  assert.equal(offsetClock.tick, 500);
  assert.equal(offsetClock.originTick, 500);
  assert.equal(offsetClock.epoch.startTick, 500);
  assert.equal(offsetClock.date().tick, 500);
  assert.equal(offsetClock.date().elapsedTicks, 0);
  assert.equal(offsetClock.date().day, 1);
  assert.equal(offsetClock.date().month, 1);
});

/* -------------------------------------------------------------------------- */
/* Exact day/month rollovers                                                  */
/* -------------------------------------------------------------------------- */

test('exact active tick counts roll over days with closed DAY_ROLLOVER events', () => {
  const clock = createEconomyClock();
  const before = clock.advance(ECONOMY_DAY_TICKS - 1);
  assert.equal(before.attemptedTicks, 143_999);
  assert.equal(before.activeTicks, 143_999);
  assert.equal(before.suspendedTicks, 0);
  assert.equal(before.suspended, false);
  assert.equal(before.events.length, 0);
  assert.equal(before.tick, 143_999);
  assert.equal(before.date.day, 1);
  assert.equal(before.date.dayIndex, 0);
  assert.equal(before.date.dayNumber, 1);

  const rollover = clock.step();
  assert.equal(rollover.attemptedTicks, 1);
  assert.equal(rollover.activeTicks, 1);
  assert.equal(rollover.suspendedTicks, 0);
  assert.equal(rollover.tick, 144_000);
  assert.equal(rollover.date.dayIndex, 1);
  assert.equal(rollover.date.day, 2);
  assert.equal(rollover.date.dayOfMonth, 2);
  assert.equal(rollover.date.dayNumber, 2);
  assert.equal(rollover.date.month, 1);
  assert.equal(rollover.date.monthIndex, 0);
  assert.equal(rollover.events.length, 1);
  const event = rollover.events[0];
  assert.deepEqual(canonicalClone(event), {
    type: ECONOMY_CLOCK_EVENTS.DAY_ROLLOVER,
    reason: ECONOMY_ROLLOVER_REASONS.TICKS_ELAPSED,
    tick: 144_000,
    epochIndex: 0,
    economyClockVersion: 'economy-clock-v1',
    configId: 'economy-clock-v1:120hz:1200s:30d',
    dayIndex: 1,
    monthIndex: 0,
    day: 2,
    month: 1,
    dayNumber: 2,
    monthNumber: 1,
  });
  assert.ok(Object.isFrozen(event));
  assert.ok(Object.isFrozen(rollover));
  assert.ok(Object.isFrozen(rollover.events));
  assert.equal(clock.tick, 144_000);

  const third = clock.advance(ECONOMY_DAY_TICKS);
  assert.equal(third.tick, 288_000);
  assert.equal(third.date.day, 3);
  assert.equal(third.events.length, 1);
  assert.equal(third.events[0].tick, 288_000);
  assert.equal(clock.events().length, 2);
  assert.equal(clock.events(1).length, 1);
  assert.equal(clock.events(1)[0].tick, 288_000);
  assert.equal(clock.events(0).length, 0);
  const stats = clock.stats();
  assert.equal(stats.activeTicks, 288_000);
  assert.equal(stats.dayRollovers, 2);
  assert.equal(stats.monthRollovers, 0);
  assert.equal(stats.eventsEmitted, 2);
  assert.equal(stats.eventCount, 2);

  expectClockError(() => clock.advance(-1), ECONOMY_CLOCK_ERROR_REASONS.INVALID_COUNT);
  expectClockError(() => clock.advance(1.5), ECONOMY_CLOCK_ERROR_REASONS.INVALID_COUNT);
  expectClockError(() => clock.advance(NaN), ECONOMY_CLOCK_ERROR_REASONS.INVALID_COUNT);
  expectClockError(() => clock.events(-1), ECONOMY_CLOCK_ERROR_REASONS.INVALID_COUNT);
});

test('thirty economic days roll over one month exactly at tick 4,320,000', () => {
  const clock = createEconomyClock();
  clock.advance(ECONOMY_MONTH_TICKS - 1);
  assert.equal(clock.tick, 4_319_999);
  assert.equal(clock.date().day, 30);
  assert.equal(clock.date().dayOfMonth, 30);
  assert.equal(clock.date().dayNumber, 30);
  assert.equal(clock.date().month, 1);
  assert.equal(clock.date().monthIndex, 0);
  assert.equal(clock.date().monthStartTick, 0);
  assert.equal(clock.date().monthEndTick, ECONOMY_MONTH_TICKS);

  const last = clock.events();
  assert.equal(last.length, 29);
  const rollover = clock.step();
  assert.equal(rollover.tick, 4_320_000);
  assert.equal(rollover.date.dayIndex, 30);
  assert.equal(rollover.date.monthIndex, 1);
  assert.equal(rollover.date.day, 1);
  assert.equal(rollover.date.dayOfMonth, 1);
  assert.equal(rollover.date.dayNumber, 31);
  assert.equal(rollover.date.month, 2);
  assert.equal(rollover.date.monthNumber, 2);
  assert.equal(rollover.date.dayStartTick, 4_320_000);
  assert.equal(rollover.date.dayEndTick, 4_464_000);
  assert.equal(rollover.date.monthStartTick, 4_320_000);
  assert.equal(rollover.date.monthEndTick, 8_640_000);
  assert.equal(rollover.date.tickInDay, 0);
  assert.equal(rollover.date.tickInMonth, 0);
  assert.equal(rollover.events.length, 2);
  const [dayEvent, monthEvent] = rollover.events;
  assert.equal(dayEvent.type, ECONOMY_CLOCK_EVENTS.DAY_ROLLOVER);
  assert.equal(dayEvent.tick, 4_320_000);
  assert.equal(dayEvent.dayIndex, 30);
  assert.equal(dayEvent.monthIndex, 1);
  assert.equal(dayEvent.day, 1);
  assert.equal(dayEvent.month, 2);
  assert.equal(dayEvent.dayNumber, 31);
  assert.equal(dayEvent.monthNumber, 2);
  assert.equal(monthEvent.type, ECONOMY_CLOCK_EVENTS.MONTH_ROLLOVER);
  assert.equal(monthEvent.tick, 4_320_000);
  assert.equal(monthEvent.dayIndex, 30);
  assert.equal(monthEvent.monthIndex, 1);
  assert.equal(monthEvent.day, 1);
  assert.equal(monthEvent.month, 2);
  assert.equal(monthEvent.dayNumber, 31);
  assert.equal(monthEvent.monthNumber, 2);
  assert.equal(monthEvent.reason, ECONOMY_ROLLOVER_REASONS.TICKS_ELAPSED);

  const stats = clock.stats();
  assert.equal(stats.tick, 4_320_000);
  assert.equal(stats.activeTicks, 4_320_000);
  assert.equal(stats.dayRollovers, 30);
  assert.equal(stats.monthRollovers, 1);
  assert.equal(stats.eventsEmitted, 31);
  assert.equal(stats.eventCount, 31);
  assert.equal(clock.events().length, 31);

  const dayBefore = economyDayPeriodAtTick(4_319_999);
  assert.equal(dayBefore.kind, 'DAY');
  assert.equal(dayBefore.periodIndex, 29);
  assert.equal(dayBefore.startTick, 4_176_000);
  assert.equal(dayBefore.endTick, 4_320_000);
  const dayAt = economyDayPeriodAtTick(4_320_000);
  assert.equal(dayAt.periodIndex, 30);
  assert.equal(dayAt.startTick, 4_320_000);
  assert.equal(dayAt.endTick, 4_464_000);
  assert.equal(dayAt.day, 1);
  assert.equal(dayAt.month, 2);

  const monthBefore = economyMonthPeriodAtTick(4_319_999);
  assert.equal(monthBefore.kind, 'MONTH');
  assert.equal(monthBefore.periodIndex, 0);
  assert.equal(monthBefore.startTick, 0);
  assert.equal(monthBefore.endTick, 4_320_000);
  const monthAt = economyMonthPeriodAtTick(4_320_000);
  assert.equal(monthAt.periodIndex, 1);
  assert.equal(monthAt.startTick, 4_320_000);
  assert.equal(monthAt.endTick, 8_640_000);
  assert.equal(monthAt.month, 2);

  assert.equal(economyNextMonthStartTick(0), 4_320_000);
  assert.equal(economyNextMonthStartTick(4_319_999), 4_320_000);
  assert.equal(economyNextMonthStartTick(4_320_000), 8_640_000);
  assert.equal(economyDayPeriodAtTick(0).economyClockVersion, 'economy-clock-v1');
  assert.equal(economyMonthPeriodAtTick(0).configId, DEFAULT_ECONOMY_CLOCK_CONFIG.configId);
});

test('bulk advance matches repeated active steps and fixture replay determinism', () => {
  const bulk = createEconomyClock();
  bulk.advance(1000, { paused: true });
  bulk.advance(1000);
  const stepped = createEconomyClock();
  stepped.advance(1000, { paused: true });
  for (let index = 0; index < 1000; index += 1) stepped.step();
  assertCanonicalEqual(bulk.snapshot(), stepped.snapshot());
  assertCanonicalEqual(bulk.readModel(), stepped.readModel());
  assert.equal(bulk.tick, 1000);
  assert.equal(stepped.tick, 1000);

  const runFixture = () => {
    const fixture = createFixture({ seed: 'economy-clock-fixture' });
    const clock = createEconomyClock();
    fixture.advance(260, ({ tick }) => {
      if (tick % 60 === 15) clock.setHostState({ paused: true });
      if (tick % 60 === 35) clock.setHostState({ paused: false });
      if (tick % 90 === 45) clock.setHostState({ focused: false });
      if (tick % 90 === 65) clock.setHostState({ focused: true });
      clock.step();
    });
    return clock.snapshot();
  };
  const first = assertDeterministic(runFixture, 'economy clock fixture replay');
  assertCanonicalEqual(first, runFixture());
  assert.ok(first.tick > 0 && first.tick < 260);
  assert.ok(first.counters.suspendedTicks > 0);

  const zero = createEconomyClock();
  const zeroResult = zero.advance(0);
  assert.equal(zeroResult.attemptedTicks, 0);
  assert.equal(zeroResult.activeTicks, 0);
  assert.equal(zeroResult.suspendedTicks, 0);
  assert.equal(zeroResult.events.length, 0);
  assert.equal(zero.tick, 0);
});

/* -------------------------------------------------------------------------- */
/* Suspension gates and offline/reload                                        */
/* -------------------------------------------------------------------------- */

test('pause, focus, visibility, offline and panel gates freeze the clock without catch-up', () => {
  const clock = createEconomyClock();
  clock.advance(100);
  assert.equal(clock.tick, 100);

  const pausedState = clock.setHostState({ paused: true });
  assert.equal(pausedState.paused, true);
  assert.ok(Object.isFrozen(pausedState));
  assert.equal(clock.suspended, true);
  assert.deepEqual(canonicalClone(clock.suspensionReasons()), ['PAUSED']);

  const pausedStep = clock.step();
  assert.equal(pausedStep.attemptedTicks, 1);
  assert.equal(pausedStep.activeTicks, 0);
  assert.equal(pausedStep.suspendedTicks, 1);
  assert.equal(pausedStep.suspended, true);
  assert.deepEqual(canonicalClone(pausedStep.suspensionReasons), ['PAUSED']);
  assert.equal(pausedStep.tick, 100);
  assert.equal(pausedStep.events.length, 0);
  assert.equal(pausedStep.date.tick, 100);

  const pausedBulk = clock.advance(500);
  assert.equal(pausedBulk.attemptedTicks, 500);
  assert.equal(pausedBulk.activeTicks, 0);
  assert.equal(pausedBulk.suspendedTicks, 500);
  assert.equal(pausedBulk.tick, 100);
  assert.equal(pausedBulk.events.length, 0);
  assert.equal(clock.tick, 100);
  assert.equal(clock.date().day, 1);
  assert.equal(clock.events().length, 0);
  let stats = clock.stats();
  assert.equal(stats.activeTicks, 100);
  assert.equal(stats.suspendedTicks, 501);
  assert.equal(stats.suspendedByReason.PAUSED, 501);

  clock.setHostState({
    paused: true,
    focused: false,
    visible: false,
    offline: true,
    panelPaused: true,
  });
  assert.deepEqual(canonicalClone(clock.suspensionReasons()), [
    ECONOMY_SUSPENSION_REASONS.PAUSED,
    ECONOMY_SUSPENSION_REASONS.FOCUS_LOST,
    ECONOMY_SUSPENSION_REASONS.PAGE_HIDDEN,
    ECONOMY_SUSPENSION_REASONS.OFFLINE,
    ECONOMY_SUSPENSION_REASONS.PANEL_PAUSED,
  ]);
  clock.advance(10);
  stats = clock.stats();
  assert.equal(stats.suspendedTicks, 511);
  assert.equal(stats.suspendedByReason.PAUSED, 511);
  assert.equal(stats.suspendedByReason.FOCUS_LOST, 0);

  clock.setHostState(allGatesPatch());
  assert.equal(clock.suspended, false);
  assert.deepEqual(canonicalClone(clock.suspensionReasons()), []);
  clock.setHostState({ focused: false });
  assert.deepEqual(canonicalClone(clock.suspensionReasons()), ['FOCUS_LOST']);
  clock.advance(1);
  clock.setHostState({ focused: true, visible: false });
  assert.deepEqual(canonicalClone(clock.suspensionReasons()), ['PAGE_HIDDEN']);
  clock.advance(1);
  clock.setHostState({ visible: true, offline: true });
  assert.deepEqual(canonicalClone(clock.suspensionReasons()), ['OFFLINE']);
  clock.advance(1);
  clock.setHostState({ offline: false, panelPaused: true });
  assert.deepEqual(canonicalClone(clock.suspensionReasons()), ['PANEL_PAUSED']);
  clock.advance(1);
  stats = clock.stats();
  assert.equal(stats.suspendedByReason.FOCUS_LOST, 1);
  assert.equal(stats.suspendedByReason.PAGE_HIDDEN, 1);
  assert.equal(stats.suspendedByReason.OFFLINE, 1);
  assert.equal(stats.suspendedByReason.PANEL_PAUSED, 1);
  assert.equal(stats.suspendedTicks, 515);

  clock.setHostState(allGatesPatch());
  const resumed = clock.step();
  assert.equal(resumed.activeTicks, 1);
  assert.equal(resumed.suspended, false);
  assert.equal(resumed.tick, 101);
  assert.equal(clock.tick, 101);

  const override = clock.step({ paused: true });
  assert.equal(override.suspended, true);
  assert.equal(override.tick, 101);
  assert.equal(clock.hostState().paused, false);
  const afterOverride = clock.step();
  assert.equal(afterOverride.tick, 102);

  expectClockError(
    () => clock.setHostState({ paused: 'yes' }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_BOOLEAN,
  );
  expectClockError(
    () => clock.setHostState({ mystery: true }),
    ECONOMY_CLOCK_ERROR_REASONS.UNKNOWN_FIELD,
  );
  expectClockError(
    () => clock.setHostState(null),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_HOST_STATE,
  );
  expectClockError(
    () => clock.step({ paused: 1 }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_BOOLEAN,
  );
  expectClockError(
    () => clock.step({ extra: true }),
    ECONOMY_CLOCK_ERROR_REASONS.UNKNOWN_FIELD,
  );
});

test('suspension at a boundary produces no rollover event and resumes exactly', () => {
  const clock = createEconomyClock();
  clock.advance(ECONOMY_DAY_TICKS - 100);
  assert.equal(clock.tick, 143_900);
  clock.setHostState({ paused: true });
  const paused = clock.advance(1000);
  assert.equal(paused.tick, 143_900);
  assert.equal(paused.date.day, 1);
  assert.equal(paused.events.length, 0);
  assert.equal(clock.events().length, 0);
  assert.equal(clock.stats().dayRollovers, 0);

  clock.setHostState({ paused: false });
  const result = clock.advance(100);
  assert.equal(result.tick, 144_000);
  assert.equal(result.date.day, 2);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].tick, 144_000);
  assert.equal(clock.stats().activeTicks, 144_000);
  assert.equal(clock.stats().suspendedTicks, 1000);
});

test('offline and reload never credit time, rollovers or commercial facts', () => {
  const source = createEconomyClock();
  source.advance(ECONOMY_DAY_TICKS + 500);
  const snapshot = source.snapshot();
  const snapshotText = canonicalJSON(snapshot);
  const tickBefore = source.tick;
  const eventsBefore = source.events().length;

  source.setHostState({ offline: true });
  const offlineResult = source.advance(ECONOMY_MONTH_TICKS * 2);
  assert.equal(offlineResult.activeTicks, 0);
  assert.equal(offlineResult.tick, tickBefore);
  assert.equal(offlineResult.events.length, 0);
  assert.equal(source.tick, tickBefore);
  assert.equal(source.events().length, eventsBefore);
  source.setHostState({ offline: false });

  const reloaded = createEconomyClock();
  const restored = reloaded.restore(snapshot);
  assert.equal(restored.restored, true);
  assert.equal(restored.tick, tickBefore);
  assert.equal(restored.epochIndex, 0);
  assert.equal(reloaded.tick, tickBefore);
  assert.equal(canonicalJSON(snapshot), snapshotText);
  assertCanonicalEqual(reloaded.snapshot(), snapshot);
  assertCanonicalEqual(reloaded.readModel(), source.readModel());
  assert.equal(reloaded.events().length, eventsBefore);
  assert.equal(reloaded.stats().activeTicks, tickBefore);
  assert.equal(reloaded.stats().dayRollovers, 1);
  assert.equal(reloaded.stats().monthRollovers, 0);

  const noStep = reloaded.advance(0);
  assert.equal(noStep.activeTicks, 0);
  assert.equal(reloaded.tick, tickBefore);

  reloaded.setHostState({ offline: true });
  reloaded.advance(ECONOMY_DAY_TICKS);
  assert.equal(reloaded.tick, tickBefore);
  reloaded.setHostState({ offline: false });
  const nextTick = reloaded.step();
  assert.equal(nextTick.tick, tickBefore + 1);
  assert.equal(nextTick.events.length, 0);

  expectClockError(() => reloaded.restore(snapshot), ECONOMY_CLOCK_ERROR_REASONS.RESTORE_NOT_EMPTY);
  assert.equal(reloaded.tick, tickBefore + 1);

  const offlineSnapshotSource = createEconomyClock();
  offlineSnapshotSource.setHostState({ offline: true });
  offlineSnapshotSource.advance(500);
  const offlineSnapshot = offlineSnapshotSource.snapshot();
  const offlineRestored = createEconomyClock();
  offlineRestored.restore(offlineSnapshot);
  assert.equal(offlineRestored.suspended, true);
  assert.deepEqual(canonicalClone(offlineRestored.suspensionReasons()), ['OFFLINE']);
  assert.equal(offlineRestored.step().tick, 0);
});

/* -------------------------------------------------------------------------- */
/* Epochs, reset and configuration change                                    */
/* -------------------------------------------------------------------------- */

test('openEpoch preserves epoch history and starts a new reporting calendar', () => {
  const clock = createEconomyClock();
  clock.advance(500);
  const initial = clock.epochHistory()[0];
  const opened = clock.openEpoch();
  assert.equal(opened.previousEpoch.index, 0);
  assert.equal(opened.epoch.index, 1);
  assert.equal(opened.epoch.startTick, 500);
  assert.equal(opened.epoch.resets, 0);
  assert.equal(opened.epoch.reason, ECONOMY_OPEN_EPOCH_REASONS.SESSION_RETURN);
  assert.equal(opened.epoch.economyClockVersion, 'economy-clock-v1');
  assert.equal(opened.epoch.configId, DEFAULT_ECONOMY_CLOCK_CONFIG.configId);
  assert.deepEqual(canonicalClone(opened.epoch.config), canonicalClone(DEFAULT_ECONOMY_CLOCK_CONFIG));
  assert.ok(Object.isFrozen(opened.epoch));
  assert.equal(opened.tick, 500);
  assert.equal(opened.epochCount, 2);
  assert.equal(opened.date.day, 1);
  assert.equal(opened.date.month, 1);
  assert.equal(opened.date.elapsedTicks, 0);
  assert.equal(opened.date.dayStartTick, 500);
  assert.equal(opened.date.dayEndTick, 144_500);
  assert.equal(opened.event.type, ECONOMY_CLOCK_EVENTS.EPOCH_OPENED);
  assert.equal(opened.event.reason, 'SESSION_RETURN');
  assert.equal(opened.event.tick, 500);
  assert.equal(opened.event.epochIndex, 1);
  assert.equal(opened.event.resets, 0);

  assert.equal(clock.tick, 500);
  assert.equal(clock.epochIndex, 1);
  assert.equal(clock.epochHistory().length, 2);
  assertCanonicalEqual(clock.epochHistory()[0], initial);
  assert.equal(clock.events().length, 1);
  assert.equal(clock.events()[0].type, ECONOMY_CLOCK_EVENTS.EPOCH_OPENED);

  clock.advance(ECONOMY_DAY_TICKS - 1);
  assert.equal(clock.date().day, 1);
  assert.equal(clock.date().dayIndex, 0);
  const rollover = clock.step();
  assert.equal(rollover.tick, 144_500);
  assert.equal(rollover.date.day, 2);
  assert.equal(rollover.date.dayIndex, 1);
  assert.equal(rollover.date.epochStartTick, 500);
  assert.equal(rollover.date.dayStartTick, 144_500);
  assert.equal(rollover.events.length, 1);
  assert.equal(rollover.events[0].epochIndex, 1);
  assert.equal(rollover.events[0].tick, 144_500);
  assertCanonicalEqual(clock.epochHistory()[0], initial);
  assert.equal(
    economyDateAtTick(144_500, { epochStartTick: 500, epochIndex: 1 }).day,
    2,
  );
  assert.equal(
    economyDateAtTick(144_500, { epochStartTick: 500, epochIndex: 1 }).dayStartTick,
    144_500,
  );

  const explicit = clock.openEpoch({ reason: 'EXPLICIT_RESET' });
  assert.equal(explicit.epoch.index, 2);
  assert.equal(explicit.epoch.startTick, 144_500);
  assert.equal(explicit.epoch.resets, 1);
  assert.equal(explicit.epoch.reason, 'EXPLICIT_RESET');
  assert.equal(explicit.event.reason, 'EXPLICIT_RESET');
  assert.equal(explicit.event.resets, 1);
  assert.equal(clock.tick, 144_500);
  assert.equal(clock.date().day, 1);
  assert.equal(clock.date().elapsedTicks, 0);
  assert.equal(clock.epochHistory().length, 3);
  assert.equal(clock.stats().epochsOpened, 2);
  assert.equal(clock.stats().explicitResets, 1);

  const sessionAgain = clock.openEpoch();
  assert.equal(sessionAgain.epoch.index, 3);
  assert.equal(sessionAgain.epoch.startTick, 144_500);
  assert.equal(sessionAgain.epoch.resets, 1);
  assert.equal(sessionAgain.epoch.reason, 'SESSION_RETURN');
  assert.equal(clock.stats().explicitResets, 1);
  assert.equal(clock.epochHistory().length, 4);
  assert.equal(clock.events().length, 4);

  const boundarySnapshot = clock.snapshot();
  const boundaryRestored = createEconomyClock();
  boundaryRestored.restore(boundarySnapshot);
  assertCanonicalEqual(boundaryRestored.snapshot(), boundarySnapshot);
  assert.equal(boundaryRestored.tick, 144_500);
  assert.equal(boundaryRestored.epochIndex, 3);
  assert.equal(boundaryRestored.events().length, 4);

  const beforeRefusals = clock.snapshot();
  expectClockError(
    () => clock.openEpoch({ reason: 'INITIAL' }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_EPOCH_REASON,
  );
  expectClockError(
    () => clock.openEpoch({ reason: 'CLOCK_CONFIG_CHANGE' }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_EPOCH_REASON,
  );
  expectClockError(
    () => clock.openEpoch({ reason: 'UNKNOWN' }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_EPOCH_REASON,
  );
  expectClockError(
    () => clock.openEpoch({ reason: 5 }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_EPOCH_REASON,
  );
  expectClockError(
    () => clock.openEpoch({ extra: true }),
    ECONOMY_CLOCK_ERROR_REASONS.UNKNOWN_FIELD,
  );
  assertCanonicalEqual(clock.snapshot(), beforeRefusals);
});

test('full reset is explicit and separate from epoch boundaries', () => {
  const clock = createEconomyClock();
  clock.advance(1000);
  clock.setHostState({ paused: true });
  clock.openEpoch({ reason: 'EXPLICIT_RESET' });
  clock.openEpoch();
  clock.advance(100, { paused: true });
  assert.equal(clock.epochHistory().length, 3);
  assert.equal(clock.events().length, 2);
  const before = clock.snapshot();

  const reset = clock.reset({ tick: 42 });
  assert.equal(reset.fullReset, true);
  assert.equal(reset.tick, 42);
  assert.equal(reset.clearedEpochs, 3);
  assert.equal(reset.clearedEvents, 2);
  assert.equal(reset.epoch.index, 0);
  assert.equal(reset.epoch.startTick, 42);
  assert.equal(reset.epoch.resets, 0);
  assert.equal(reset.epoch.reason, ECONOMY_EPOCH_REASONS.INITIAL);
  assert.equal(reset.config.configId, DEFAULT_ECONOMY_CLOCK_CONFIG.configId);
  assert.ok(Object.isFrozen(reset));

  assert.equal(clock.tick, 42);
  assert.equal(clock.originTick, 42);
  assert.equal(clock.epochIndex, 0);
  assert.equal(clock.epochHistory().length, 1);
  assert.equal(clock.events().length, 0);
  assert.equal(clock.date().tick, 42);
  assert.equal(clock.date().elapsedTicks, 0);
  assert.equal(clock.date().day, 1);
  assert.equal(clock.date().month, 1);
  assert.equal(clock.hostState().paused, false);
  const stats = clock.stats();
  assert.equal(stats.activeTicks, 0);
  assert.equal(stats.suspendedTicks, 0);
  assert.equal(stats.dayRollovers, 0);
  assert.equal(stats.monthRollovers, 0);
  assert.equal(stats.epochsOpened, 0);
  assert.equal(stats.explicitResets, 0);
  assert.equal(stats.eventsEmitted, 0);
  assert.equal(stats.eventCount, 0);
  assert.equal(stats.epochHistoryCount, 1);
  assert.notEqual(canonicalJSON(before), canonicalJSON(clock.snapshot()));

  const defaultReset = clock.reset();
  assert.equal(defaultReset.tick, 0);
  assert.equal(clock.tick, 0);
  assert.equal(clock.originTick, 0);
  expectClockError(() => clock.reset({ tick: -1 }), ECONOMY_CLOCK_ERROR_REASONS.INVALID_TICK);
  expectClockError(() => clock.reset({ tick: 1.5 }), ECONOMY_CLOCK_ERROR_REASONS.INVALID_TICK);
  expectClockError(() => clock.reset({ extra: true }), ECONOMY_CLOCK_ERROR_REASONS.UNKNOWN_FIELD);
});

test('clock configuration change opens a new reporting epoch and preserves old history', () => {
  const clock = createEconomyClock();
  clock.advance(100);
  const oldEpoch = clock.epochHistory()[0];
  const changed = clock.reconfigure({
    clockVersion: 'economy-clock-v2',
    daySeconds: 60,
    daysPerMonth: 10,
  });
  assert.equal(changed.epoch.index, 1);
  assert.equal(changed.epoch.startTick, 100);
  assert.equal(changed.epoch.resets, 0);
  assert.equal(changed.epoch.reason, ECONOMY_EPOCH_REASONS.CLOCK_CONFIG_CHANGE);
  assert.equal(changed.epoch.economyClockVersion, 'economy-clock-v2');
  assert.equal(changed.epoch.config.dayTicks, 7200);
  assert.equal(changed.epoch.config.monthTicks, 72_000);
  assert.equal(changed.epoch.config.daysPerMonth, 10);
  assert.equal(changed.config.configId, 'economy-clock-v2:120hz:60s:10d');
  assert.equal(changed.event.type, ECONOMY_CLOCK_EVENTS.EPOCH_OPENED);
  assert.equal(changed.event.reason, 'CLOCK_CONFIG_CHANGE');
  assert.equal(changed.event.economyClockVersion, 'economy-clock-v2');
  assert.equal(changed.event.configId, 'economy-clock-v2:120hz:60s:10d');
  assert.equal(changed.date.day, 1);
  assert.equal(changed.date.month, 1);
  assert.equal(changed.date.dayEndTick, 7300);

  assert.equal(clock.tick, 100);
  assert.equal(clock.epochIndex, 1);
  assert.equal(clock.config.configId, 'economy-clock-v2:120hz:60s:10d');
  assert.equal(clock.readModel().economyClockVersion, 'economy-clock-v2');
  assertCanonicalEqual(clock.epochHistory()[0], oldEpoch);
  assert.equal(clock.epochHistory().length, 2);
  assert.equal(clock.events().length, 1);

  const dayTwo = clock.advance(7200);
  assert.equal(dayTwo.tick, 7300);
  assert.equal(dayTwo.date.day, 2);
  assert.equal(dayTwo.date.month, 1);
  assert.equal(dayTwo.events.length, 1);
  assert.equal(dayTwo.events[0].economyClockVersion, 'economy-clock-v2');
  assert.equal(dayTwo.events[0].tick, 7300);

  const monthRoll = clock.advance(72_000 - 7200);
  assert.equal(monthRoll.tick, 72_100);
  assert.equal(monthRoll.date.dayIndex, 10);
  assert.equal(monthRoll.date.monthIndex, 1);
  assert.equal(monthRoll.date.day, 1);
  assert.equal(monthRoll.date.month, 2);
  assert.equal(monthRoll.events.length, 10);
  assert.equal(monthRoll.events[9].type, ECONOMY_CLOCK_EVENTS.MONTH_ROLLOVER);
  assert.equal(monthRoll.events[9].economyClockVersion, 'economy-clock-v2');
  assertCanonicalEqual(clock.epochHistory()[0], oldEpoch);

  const beforeSame = clock.snapshot();
  expectClockError(
    () => clock.reconfigure({}),
    ECONOMY_CLOCK_ERROR_REASONS.CONFIG_UNCHANGED,
  );
  expectClockError(
    () => clock.reconfigure({ clockVersion: 'economy-clock-v2' }),
    ECONOMY_CLOCK_ERROR_REASONS.CONFIG_UNCHANGED,
  );
  expectClockError(
    () => clock.reconfigure({ tickHz: 60 }),
    ECONOMY_CLOCK_ERROR_REASONS.UNSUPPORTED_TICK_RATE,
  );
  expectClockError(
    () => clock.reconfigure({ dayTicks: 1 }),
    ECONOMY_CLOCK_ERROR_REASONS.UNKNOWN_FIELD,
  );
  expectClockError(
    () => clock.reconfigure({ daysPerMonth: 0 }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_DAYS_PER_MONTH,
  );
  assertCanonicalEqual(clock.snapshot(), beforeSame);

  const snapshotAfterChange = clock.snapshot();
  const reloaded = createEconomyClock();
  reloaded.restore(snapshotAfterChange);
  assertCanonicalEqual(reloaded.snapshot(), snapshotAfterChange);
  assert.equal(reloaded.readModel().economyClockVersion, 'economy-clock-v2');
  assert.equal(reloaded.epochHistory()[0].config.dayTicks, 144_000);
  assert.equal(reloaded.epochHistory()[1].config.dayTicks, 7200);

  const resetAfterChange = reloaded.reset();
  assert.equal(resetAfterChange.config.configId, DEFAULT_ECONOMY_CLOCK_CONFIG.configId);
  assert.equal(reloaded.config.configId, DEFAULT_ECONOMY_CLOCK_CONFIG.configId);
});

test('epoch history and event log capacities refuse or evict explicitly', () => {
  const limited = createEconomyClock({ maxEpochs: 2 });
  limited.openEpoch();
  const before = limited.snapshot();
  expectClockError(
    () => limited.openEpoch(),
    ECONOMY_CLOCK_ERROR_REASONS.EPOCH_HISTORY_LIMIT,
  );
  expectClockError(
    () => limited.openEpoch({ reason: 'EXPLICIT_RESET' }),
    ECONOMY_CLOCK_ERROR_REASONS.EPOCH_HISTORY_LIMIT,
  );
  expectClockError(
    () => limited.reconfigure({ daySeconds: 60 }),
    ECONOMY_CLOCK_ERROR_REASONS.EPOCH_HISTORY_LIMIT,
  );
  assertCanonicalEqual(limited.snapshot(), before);

  const boundedEvents = createEconomyClock({ maxEvents: 2 });
  boundedEvents.advance(ECONOMY_DAY_TICKS * 3);
  assert.equal(boundedEvents.stats().dayRollovers, 3);
  assert.equal(boundedEvents.stats().eventsEmitted, 3);
  assert.equal(boundedEvents.stats().eventsEvicted, 1);
  assert.equal(boundedEvents.stats().eventCount, 2);
  assert.equal(boundedEvents.events().length, 2);
  assert.equal(boundedEvents.events()[0].tick, 2 * ECONOMY_DAY_TICKS);
  assert.equal(boundedEvents.events()[1].tick, 3 * ECONOMY_DAY_TICKS);

  const snapshot = boundedEvents.snapshot();
  const restored = createEconomyClock({ maxEvents: 2 });
  restored.restore(snapshot);
  assertCanonicalEqual(restored.snapshot(), snapshot);
  const tooSmall = createEconomyClock({ maxEvents: 1 });
  expectClockError(
    () => tooSmall.restore(snapshot),
    ECONOMY_CLOCK_ERROR_REASONS.EVENT_INVALID,
  );
  assert.equal(tooSmall.snapshot().events.length, 0);

  expectClockError(
    () => createEconomyClock({ maxEvents: 0 }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_LIMIT,
  );
  expectClockError(
    () => createEconomyClock({ maxEpochs: ECONOMY_CLOCK_LIMITS.hardMaxEpochs + 1 }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_LIMIT,
  );
  expectClockError(
    () => createEconomyClock({ mystery: true }),
    ECONOMY_CLOCK_ERROR_REASONS.UNKNOWN_FIELD,
  );
});

/* -------------------------------------------------------------------------- */
/* Snapshots, validation and pure helpers                                     */
/* -------------------------------------------------------------------------- */

test('snapshots are deeply frozen and restore validates atomically', () => {
  const clock = createEconomyClock();
  clock.advance(ECONOMY_DAY_TICKS + 25);
  clock.openEpoch({ reason: 'EXPLICIT_RESET' });
  clock.advance(50);
  const snapshot = clock.snapshot();
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.epochs));
  assert.ok(Object.isFrozen(snapshot.events));
  assert.ok(Object.isFrozen(snapshot.counters));
  assert.ok(Object.isFrozen(snapshot.counters.suspendedByReason));
  assert.ok(Object.isFrozen(snapshot.config));
  assert.ok(Object.isFrozen(snapshot.epoch));
  assert.ok(Object.isFrozen(snapshot.hostState));
  for (const event of snapshot.events) assert.ok(Object.isFrozen(event));
  for (const epoch of snapshot.epochs) {
    assert.ok(Object.isFrozen(epoch));
    assert.ok(Object.isFrozen(epoch.config));
  }
  assert.throws(() => { snapshot.tick = 1; }, TypeError);

  const freshBefore = canonicalJSON(createEconomyClock().snapshot());
  const invalidCases = [];
  const wrongVersion = canonicalClone(snapshot);
  wrongVersion.version = 'other-version';
  invalidCases.push([wrongVersion, ECONOMY_CLOCK_ERROR_REASONS.SNAPSHOT_VERSION]);
  const wrongUnits = canonicalClone(snapshot);
  wrongUnits.units = 'IMPERIAL';
  invalidCases.push([wrongUnits, ECONOMY_CLOCK_ERROR_REASONS.SNAPSHOT_VERSION]);
  const missingField = canonicalClone(snapshot);
  delete missingField.counters;
  invalidCases.push([missingField, ECONOMY_CLOCK_ERROR_REASONS.INVALID_SNAPSHOT]);
  const unknownField = canonicalClone(snapshot);
  unknownField.extra = true;
  invalidCases.push([unknownField, ECONOMY_CLOCK_ERROR_REASONS.UNKNOWN_FIELD]);
  const badCounter = canonicalClone(snapshot);
  badCounter.counters.activeTicks += 1;
  invalidCases.push([badCounter, ECONOMY_CLOCK_ERROR_REASONS.COUNTER_INVALID]);
  const badSuspended = canonicalClone(snapshot);
  badSuspended.counters.suspendedTicks = 5;
  invalidCases.push([badSuspended, ECONOMY_CLOCK_ERROR_REASONS.COUNTER_INVALID]);
  const badEvent = canonicalClone(snapshot);
  badEvent.events[0].tick += 1;
  invalidCases.push([badEvent, ECONOMY_CLOCK_ERROR_REASONS.EVENT_INVALID]);
  const badEventType = canonicalClone(snapshot);
  badEventType.events[0].type = 'SOMETHING_ELSE';
  invalidCases.push([badEventType, ECONOMY_CLOCK_ERROR_REASONS.EVENT_INVALID]);
  const badEpoch = canonicalClone(snapshot);
  badEpoch.epochs[1].startTick = 999_999_999;
  invalidCases.push([badEpoch, ECONOMY_CLOCK_ERROR_REASONS.EPOCH_INVALID]);
  const badEpochReason = canonicalClone(snapshot);
  badEpochReason.epochs[0].reason = 'SESSION_RETURN';
  invalidCases.push([badEpochReason, ECONOMY_CLOCK_ERROR_REASONS.EPOCH_INVALID]);
  const badConfig = canonicalClone(snapshot);
  badConfig.config.daySeconds = 999;
  invalidCases.push([badConfig, ECONOMY_CLOCK_ERROR_REASONS.INVALID_SNAPSHOT]);
  const badHost = canonicalClone(snapshot);
  badHost.hostState.paused = 'no';
  invalidCases.push([badHost, ECONOMY_CLOCK_ERROR_REASONS.INVALID_SNAPSHOT]);

  for (const [candidate, reason] of invalidCases) {
    const fresh = createEconomyClock();
    expectClockError(() => fresh.restore(candidate), reason);
    assert.equal(canonicalJSON(fresh.snapshot()), freshBefore);
    assert.equal(fresh.tick, 0);
  }

  const restoreTarget = createEconomyClock();
  const restored = restoreTarget.restore(snapshot);
  assert.equal(restored.restored, true);
  assert.equal(restored.tick, snapshot.tick);
  assert.equal(restored.epochIndex, snapshot.epoch.index);
  assertCanonicalEqual(restoreTarget.snapshot(), snapshot);
  assertCanonicalEqual(restoreTarget.readModel(), clock.readModel());
  assert.equal(restoreTarget.events().length, snapshot.events.length);

  expectClockError(
    () => restoreTarget.restore(snapshot),
    ECONOMY_CLOCK_ERROR_REASONS.RESTORE_NOT_EMPTY,
  );
});

test('pure calendar helpers match clock read models with offsets and custom configs', () => {
  const custom = createEconomyClockConfig({
    clockVersion: 'custom-clock-v1',
    daySeconds: 60,
    daysPerMonth: 10,
  });
  const offset = economyDateAtTick(100, {
    epochStartTick: 100,
    epochIndex: 7,
    config: custom,
  });
  assert.equal(offset.tick, 100);
  assert.equal(offset.epochIndex, 7);
  assert.equal(offset.epochStartTick, 100);
  assert.equal(offset.elapsedTicks, 0);
  assert.equal(offset.economyClockVersion, 'custom-clock-v1');
  assert.equal(offset.configId, custom.configId);
  assert.equal(offset.day, 1);
  assert.equal(offset.month, 1);
  assert.equal(offset.dayStartTick, 100);
  assert.equal(offset.dayEndTick, 7300);
  assert.equal(offset.monthEndTick, 72_100);

  const twoDays = economyDateAtTick(100 + 7200, {
    epochStartTick: 100,
    epochIndex: 7,
    config: custom,
  });
  assert.equal(twoDays.day, 2);
  assert.equal(twoDays.dayIndex, 1);
  assert.equal(twoDays.tickInDay, 0);
  assert.equal(twoDays.secondOfDay, 0);

  const oneMonth = economyDateAtTick(100 + 72_000, {
    epochStartTick: 100,
    epochIndex: 7,
    config: custom,
  });
  assert.equal(oneMonth.monthIndex, 1);
  assert.equal(oneMonth.month, 2);
  assert.equal(oneMonth.day, 1);
  assert.equal(oneMonth.dayIndex, 10);
  assert.equal(oneMonth.dayNumber, 11);
  assert.equal(oneMonth.monthStartTick, 72_100);
  assert.equal(oneMonth.monthEndTick, 144_100);

  const dayPeriod = economyDayPeriodAtTick(100 + 7200 + 30, {
    epochStartTick: 100,
    epochIndex: 7,
    config: custom,
  });
  assert.equal(dayPeriod.kind, 'DAY');
  assert.equal(dayPeriod.periodIndex, 1);
  assert.equal(dayPeriod.startTick, 7300);
  assert.equal(dayPeriod.endTick, 14_500);
  assert.equal(dayPeriod.durationTicks, 7200);
  assert.equal(dayPeriod.tick, 7330);
  assert.equal(dayPeriod.day, 2);
  assert.equal(dayPeriod.economyClockVersion, 'custom-clock-v1');
  assert.equal(dayPeriod.configId, custom.configId);

  const monthPeriod = economyMonthPeriodAtTick(100 + 72_000, {
    epochStartTick: 100,
    epochIndex: 7,
    config: custom,
  });
  assert.equal(monthPeriod.kind, 'MONTH');
  assert.equal(monthPeriod.periodIndex, 1);
  assert.equal(monthPeriod.startTick, 72_100);
  assert.equal(monthPeriod.endTick, 144_100);
  assert.equal(monthPeriod.durationTicks, 72_000);
  assert.equal(
    economyNextMonthStartTick(100 + 30, {
      epochStartTick: 100,
      epochIndex: 7,
      config: custom,
    }),
    72_100,
  );

  const clock = createEconomyClock({
    startTick: 100,
    clockVersion: 'custom-clock-v1',
    daySeconds: 60,
    daysPerMonth: 10,
  });
  clock.advance(75_000);
  assertCanonicalEqual(clock.date(), economyDateAtTick(75_100, {
    epochStartTick: 100,
    epochIndex: 0,
    config: custom,
  }));
  assertCanonicalEqual(clock.readModel().date, clock.date());
  assert.equal(clock.readModel().economyClockVersion, 'custom-clock-v1');
  assert.equal(
    economyDayPeriodAtTick(75_100, {
      epochStartTick: 100,
      epochIndex: 0,
      config: clock.config,
    }).endTick,
    clock.date().dayEndTick,
  );

  expectClockError(
    () => economyDateAtTick(99, { epochStartTick: 100 }),
    ECONOMY_CLOCK_ERROR_REASONS.STALE_TICK,
  );
  expectClockError(
    () => economyDateAtTick(-1),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_TICK,
  );
  expectClockError(
    () => economyDateAtTick(1.5),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_TICK,
  );
  expectClockError(
    () => economyDateAtTick(0, { epochIndex: -1 }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_EPOCH_INDEX,
  );
  expectClockError(
    () => economyDateAtTick(0, { epochStartTick: -1 }),
    ECONOMY_CLOCK_ERROR_REASONS.INVALID_TICK,
  );
  expectClockError(
    () => economyDateAtTick(0, { unknown: true }),
    ECONOMY_CLOCK_ERROR_REASONS.UNKNOWN_FIELD,
  );
  expectClockError(
    () => economyDateAtTick(0, { config: { tickHz: 60 } }),
    ECONOMY_CLOCK_ERROR_REASONS.UNSUPPORTED_TICK_RATE,
  );
  assert.equal(
    ECONOMY_SUSPENSION_REASON_LIST.length,
    Object.values(ECONOMY_SUSPENSION_REASONS).length,
  );
});

test('dispose stops further clock use and is idempotent', () => {
  const clock = createEconomyClock();
  clock.advance(10);
  assert.deepEqual(canonicalClone(clock.dispose()), { disposed: true });
  assert.equal(clock.disposed, true);
  assert.deepEqual(canonicalClone(clock.dispose()), { disposed: true });
  expectClockError(() => clock.step(), ECONOMY_CLOCK_ERROR_REASONS.DISPOSED);
  expectClockError(() => clock.advance(1), ECONOMY_CLOCK_ERROR_REASONS.DISPOSED);
  expectClockError(() => clock.snapshot(), ECONOMY_CLOCK_ERROR_REASONS.DISPOSED);
});

test('economy clock source uses no wall clock, timers, markup tree, renderer or unseeded randomness', () => {
  const source = readSource('src/sim/economy-clock.js');
  for (const token of [
    'Date',
    'performance',
    'setTimeout',
    'setInterval',
    'requestAnimationFrame',
    'Math.random',
    'window',
    'document',
    'THREE',
    'navigator',
    'localStorage',
  ]) {
    assert.equal(
      new RegExp(`\\b${token.replace('.', '\\.')}\\b`).test(source),
      false,
      token,
    );
  }
});
