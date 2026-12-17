/**
 * Deterministic tests for the validated event bus and fixed-120-Hz scheduler
 * (PBI 289).
 *
 * Covers strict envelope/payload validation, refusal before any effect, stale
 * ticks, foreign identity/entities, bounded logs/registries/queues, exact
 * frequency scheduling without drift, six entity phases, identity-fenced
 * urgent invalidation with coalescing, terminal callback faults, context/cache
 * invalidation, replay determinism and absence of wall-clock/DOM/renderer use.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ANALYSIS_CADENCE_TICKS,
  CONTEXT_CACHE_TICKS,
  DECISION_CADENCE_TICKS,
  ENTITY_PHASE_COUNT,
  EVENT_LIMITS,
  EVENT_REASON,
  EVENT_VERSION,
  FIXED_DT,
  TICK_HZ,
  createEventBus,
  createScheduler,
  defineEventType,
  entityPhase,
  frequencyForTicks,
  isTickDue,
  parseEventJSON,
  phaseOffsetTicks,
  ticksForFrequency,
  validateEvent,
} from '../src/sim/events.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalClone,
  canonicalEqual,
  createFixture,
  runTicks,
} from './helpers/index.mjs';

const COLLISION_TYPE = defineEventType('COLLISION_TEST', {
  entities: { min: 1, max: 2 },
  payload: {
    impulseNs: { type: 'number', min: 0, max: 1e12 },
    otherEntityId: { type: 'entity', required: false },
    tags: { type: 'array', items: { type: 'enum', values: ['a', 'b'] }, required: false, maxItems: 4 },
    meta: {
      type: 'object',
      required: false,
      nullable: true,
      fields: { ordinal: { type: 'integer', min: 0, max: 9 } },
    },
    ok: { type: 'boolean', required: false },
    note: { type: 'string', required: false, maxLength: 16 },
  },
});

function makeBus(overrides = {}) {
  return createEventBus({
    sessionId: 'session-1',
    worldEpoch: 2,
    learningEpoch: 3,
    tick: 5,
    entities: ['vehicle:0', 'vehicle:1'],
    eventTypes: { COLLISION_TEST: COLLISION_TYPE },
    maxLog: 8,
    maxDedup: 8,
    ...overrides,
  });
}

function validEvent(overrides = {}) {
  return {
    version: EVENT_VERSION,
    eventId: 'evt-1',
    type: 'COLLISION_TEST',
    tick: 5,
    sessionId: 'session-1',
    worldEpoch: 2,
    learningEpoch: 3,
    entities: ['vehicle:1', 'vehicle:0'],
    payload: { impulseNs: 1200, tags: ['a', 'b'], meta: { ordinal: 2 }, ok: true, note: 'hit' },
    ...overrides,
  };
}

test('fixed tick constants and frequency helpers declare 120 Hz exactly', () => {
  assert.equal(TICK_HZ, 120);
  assert.equal(FIXED_DT, 1 / 120);
  assert.equal(DECISION_CADENCE_TICKS, 12);
  assert.equal(ANALYSIS_CADENCE_TICKS, 6);
  assert.equal(CONTEXT_CACHE_TICKS, 6);
  assert.equal(ENTITY_PHASE_COUNT, 6);
  assert.equal(ticksForFrequency(10), 12);
  assert.equal(ticksForFrequency(20), 6);
  assert.equal(ticksForFrequency(1), 120);
  assert.equal(ticksForFrequency(0.5), 240);
  assert.equal(frequencyForTicks(12), 10);
  assert.throws(() => ticksForFrequency(7), RangeError);
  assert.throws(() => ticksForFrequency(0), RangeError);
  assert.throws(() => ticksForFrequency(Number.NaN), RangeError);
  assert.throws(() => frequencyForTicks(0), RangeError);
  assert.equal(phaseOffsetTicks(12, 0), 0);
  assert.equal(phaseOffsetTicks(12, 5), 10);
  assert.equal(phaseOffsetTicks(6, 5), 5);
  assert.equal(isTickDue(24, { periodTicks: 12, offsetTicks: 2 }), false);
  assert.equal(isTickDue(26, { periodTicks: 12, offsetTicks: 2 }), true);
  assert.equal(isTickDue(2, { anchorTick: 2, periodTicks: 12, offsetTicks: 0 }), true);
  assert.equal(isTickDue(1, { anchorTick: 2, periodTicks: 12, offsetTicks: 0 }), false);
  assert.ok(EVENT_LIMITS.maxBusLog > 0 && EVENT_LIMITS.maxUrgentQueue > 0);
});

test('event bus accepts a valid versioned event, freezes it and notifies subscribers', () => {
  const bus = makeBus();
  const all = [];
  const filtered = [];
  const other = [];
  const unsubscribeAll = bus.subscribe((event) => all.push(event));
  bus.subscribe((event) => filtered.push(event), { types: ['COLLISION_TEST'] });
  bus.subscribe((event) => other.push(event), { types: ['OTHER_EVENT'] });

  const input = validEvent();
  const result = bus.publish(input);
  assert.equal(result.ok, true);
  assert.equal(result.delivered, 2);
  assert.equal(result.faults, 0);
  assert.equal(all.length, 1);
  assert.equal(filtered.length, 1);
  assert.equal(other.length, 0);
  assert.equal(all[0], result.event);
  assert.equal(Object.isFrozen(result.event), true);
  assert.equal(Object.isFrozen(result.event.entities), true);
  assert.equal(Object.isFrozen(result.event.payload), true);
  assert.equal(Object.isFrozen(result.event.payload.tags), true);
  assert.equal(Object.isFrozen(result.event.payload.meta), true);
  assert.deepEqual(result.event.entities, ['vehicle:0', 'vehicle:1']);
  assert.deepEqual(result.event.payload, {
    impulseNs: 1200,
    tags: ['a', 'b'],
    meta: { ordinal: 2 },
    ok: true,
    note: 'hit',
  });
  assert.throws(() => { result.event.payload.impulseNs = 1; }, TypeError);
  assert.throws(() => { result.event.payload.tags.push('b'); }, TypeError);

  // Caller mutation after publish cannot alter the logged frozen event.
  input.payload.tags.push('b');
  input.payload.impulseNs = 999;
  assert.equal(bus.recentEvents()[0].payload.impulseNs, 1200);
  assert.deepEqual(bus.recentEvents()[0].payload.tags, ['a', 'b']);

  // Bounded identity dedup refuses exact duplicates and conflicting reuse.
  const duplicate = bus.publish(validEvent());
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, EVENT_REASON.DUPLICATE_EVENT);
  const conflict = bus.publish(validEvent({ payload: { impulseNs: 5 } }));
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, EVENT_REASON.EVENT_ID_CONFLICT);
  assert.equal(all.length, 1);
  assert.equal(bus.recentEvents().length, 1);
  const stats = bus.stats();
  assert.equal(stats.accepted, 1);
  assert.equal(stats.duplicateEvents, 1);
  assert.equal(stats.conflictingEvents, 1);
  assert.equal(stats.logSize, 1);
  unsubscribeAll();
  assert.equal(bus.stats().subscriberCount, 2);
});

test('envelope and typed payload validation rejects unknown, missing, duplicate and malformed fields before any effect', () => {
  const bus = makeBus();
  const seen = [];
  bus.subscribe((event) => seen.push(event));
  const cases = [];

  const expectRefusal = (label, event, reason, field) => {
    const result = bus.publish(event);
    cases.push({ label, result });
    assert.equal(result.ok, false, `${label} should be refused`);
    assert.equal(result.reason, reason, `${label} reason`);
    if (field !== undefined) assert.equal(result.field, field, `${label} field`);
  };

  expectRefusal('extra envelope field', validEvent({ extra: 1 }), EVENT_REASON.UNKNOWN_FIELD, 'extra');
  {
    const missing = validEvent();
    delete missing.tick;
    expectRefusal('missing tick', missing, EVENT_REASON.MISSING_FIELD, 'tick');
  }
  expectRefusal('wrong version', validEvent({ version: 2 }), EVENT_REASON.INVALID_VERSION, 'version');
  expectRefusal('empty eventId', validEvent({ eventId: '' }), EVENT_REASON.INVALID_EVENT_ID, 'eventId');
  expectRefusal('long eventId', validEvent({ eventId: 'x'.repeat(257) }), EVENT_REASON.INVALID_EVENT_ID, 'eventId');
  expectRefusal('bad type format', validEvent({ type: 'bad' }), EVENT_REASON.INVALID_EVENT_TYPE, 'type');
  expectRefusal('unknown type', validEvent({ type: 'UNKNOWN_TYPE' }), EVENT_REASON.UNKNOWN_EVENT_TYPE, 'type');
  expectRefusal('negative tick', validEvent({ tick: -1 }), EVENT_REASON.INVALID_TICK, 'tick');
  expectRefusal('fractional tick', validEvent({ tick: 5.5 }), EVENT_REASON.INVALID_TICK, 'tick');
  expectRefusal('bad session', validEvent({ sessionId: 5 }), EVENT_REASON.INVALID_FIELD, 'sessionId');
  expectRefusal('bad world epoch', validEvent({ worldEpoch: -1 }), EVENT_REASON.INVALID_FIELD, 'worldEpoch');
  expectRefusal('bad learning epoch', validEvent({ learningEpoch: 1.2 }), EVENT_REASON.INVALID_FIELD, 'learningEpoch');
  expectRefusal('entities not array', validEvent({ entities: 'vehicle:0' }), EVENT_REASON.INVALID_ENTITIES, 'entities');
  expectRefusal('invalid entity id', validEvent({ entities: [' '] }), EVENT_REASON.INVALID_ENTITY_ID, 'entities[0]');
  expectRefusal('duplicate entity', validEvent({ entities: ['vehicle:0', 'vehicle:0'] }), EVENT_REASON.DUPLICATE_ENTITY, 'entities[1]');
  expectRefusal('too few entities', validEvent({ entities: [] }), EVENT_REASON.INVALID_ENTITIES, 'entities');
  expectRefusal('extra payload field', validEvent({ payload: { impulseNs: 1, extra: true } }), EVENT_REASON.UNKNOWN_FIELD, 'payload.extra');
  expectRefusal('missing payload field', validEvent({ payload: {} }), EVENT_REASON.MISSING_FIELD, 'payload.impulseNs');
  expectRefusal('payload wrong type', validEvent({ payload: { impulseNs: 'fast' } }), EVENT_REASON.INVALID_PAYLOAD, 'payload.impulseNs');
  expectRefusal('payload NaN', validEvent({ payload: { impulseNs: Number.NaN } }), EVENT_REASON.INVALID_PAYLOAD, 'payload.impulseNs');
  expectRefusal('payload range', validEvent({ payload: { impulseNs: 1e13 } }), EVENT_REASON.INVALID_PAYLOAD, 'payload.impulseNs');
  expectRefusal('payload string too long', validEvent({ payload: { impulseNs: 1, note: 'x'.repeat(17) } }), EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, 'payload.note');
  expectRefusal('payload array limit', validEvent({ payload: { impulseNs: 1, tags: ['a', 'a', 'a', 'a', 'a'] } }), EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, 'payload.tags');
  expectRefusal('payload enum unknown', validEvent({ payload: { impulseNs: 1, tags: ['c'] } }), EVENT_REASON.INVALID_PAYLOAD, 'payload.tags[0]');
  expectRefusal('nested unknown field', validEvent({ payload: { impulseNs: 1, meta: { ordinal: 1, extra: 1 } } }), EVENT_REASON.UNKNOWN_FIELD, 'payload.meta.extra');
  expectRefusal('nested integer wrong', validEvent({ payload: { impulseNs: 1, meta: { ordinal: 1.5 } } }), EVENT_REASON.INVALID_PAYLOAD, 'payload.meta.ordinal');
  expectRefusal('payload array not object', validEvent({ payload: [] }), EVENT_REASON.INVALID_PAYLOAD, 'payload');
  {
    const symbolEvent = validEvent();
    symbolEvent[Symbol('extra')] = 1;
    expectRefusal('symbol envelope key', symbolEvent, EVENT_REASON.SYMBOL_FIELD);
  }
  {
    const accessorEvent = validEvent();
    Object.defineProperty(accessorEvent, 'eventId', {
      enumerable: true,
      configurable: true,
      get() { return 'evt-accessor'; },
    });
    expectRefusal('accessor envelope key', accessorEvent, EVENT_REASON.ACCESSOR_FIELD, 'eventId');
  }
  {
    const accessorPayload = validEvent();
    Object.defineProperty(accessorPayload.payload, 'note', {
      enumerable: true,
      configurable: true,
      get() { return 'x'; },
    });
    expectRefusal('accessor payload key', accessorPayload, EVENT_REASON.ACCESSOR_FIELD, 'payload.note');
  }
  expectRefusal('class instance payload', validEvent({ payload: new Map() }), EVENT_REASON.INVALID_PAYLOAD, 'payload');

  // Extra envelope and payload fields are detected even if the same value
  // shape would otherwise be valid; refusals never touch log/subscribers.
  assert.equal(seen.length, 0);
  assert.equal(bus.recentEvents().length, 0);
  assert.equal(bus.stats().accepted, 0);
  assert.equal(bus.stats().refused, cases.length);
  for (const { label, result } of cases) {
    assert.ok(EVENT_REASON[result.reason] === result.reason, `${label} must use a closed code`);
  }
});

test('strict JSON input rejects duplicate fields before validation and accepts valid text', () => {
  const dupObject = parseEventJSON('{"a":1,"a":2}');
  assert.equal(dupObject.ok, false);
  assert.equal(dupObject.reason, EVENT_REASON.DUPLICATE_FIELD);
  assert.equal(dupObject.field, 'a');

  const nestedDup = parseEventJSON('{"payload":{"x":1,"x":2}}');
  assert.equal(nestedDup.ok, false);
  assert.equal(nestedDup.reason, EVENT_REASON.DUPLICATE_FIELD);
  assert.equal(nestedDup.field, 'payload.x');

  assert.equal(parseEventJSON('{"a":1,}').reason, EVENT_REASON.INVALID_JSON);
  assert.equal(parseEventJSON('{"a":1} trailing').reason, EVENT_REASON.INVALID_JSON);
  assert.equal(parseEventJSON(42).reason, EVENT_REASON.INVALID_JSON);

  const bus = makeBus();
  const jsonDuplicate = JSON.stringify(validEvent())
    .replace('"impulseNs":1200', '"impulseNs":1200,"impulseNs":1300');
  const duplicateResult = bus.publish(jsonDuplicate);
  assert.equal(duplicateResult.ok, false);
  assert.equal(duplicateResult.reason, EVENT_REASON.DUPLICATE_FIELD);
  assert.equal(duplicateResult.field, 'payload.impulseNs');

  const duplicateEnvelope = JSON.stringify(validEvent()).replace('"tick":5', '"tick":5,"tick":5');
  const duplicateEnvelopeResult = bus.publish(duplicateEnvelope);
  assert.equal(duplicateEnvelopeResult.ok, false);
  assert.equal(duplicateEnvelopeResult.reason, EVENT_REASON.DUPLICATE_FIELD);
  assert.equal(duplicateEnvelopeResult.field, 'tick');

  assert.equal(bus.recentEvents().length, 0);
  const okResult = bus.publish(JSON.stringify(validEvent({ eventId: 'evt-json' })));
  assert.equal(okResult.ok, true);
  assert.equal(bus.recentEvents().length, 1);
  assert.deepEqual(bus.recentEvents()[0].entities, ['vehicle:0', 'vehicle:1']);
});

test('stale/future ticks, foreign session/epochs and foreign entities are refused before any effect', () => {
  const bus = makeBus();
  const seen = [];
  bus.subscribe((event) => seen.push(event));
  const refused = (event, reason, field) => {
    const result = bus.publish(event);
    assert.equal(result.ok, false, `${reason} expected refusal`);
    assert.equal(result.reason, reason);
    if (field !== undefined) assert.equal(result.field, field);
  };

  refused(validEvent({ tick: 4 }), EVENT_REASON.STALE_TICK, 'tick');
  refused(validEvent({ tick: 6 }), EVENT_REASON.FUTURE_TICK, 'tick');
  refused(validEvent({ sessionId: 'session-other' }), EVENT_REASON.FOREIGN_SESSION, 'sessionId');
  refused(validEvent({ worldEpoch: 3 }), EVENT_REASON.FOREIGN_WORLD_EPOCH, 'worldEpoch');
  refused(validEvent({ learningEpoch: 4 }), EVENT_REASON.FOREIGN_LEARNING_EPOCH, 'learningEpoch');
  refused(validEvent({ entities: ['vehicle:99'] }), EVENT_REASON.FOREIGN_ENTITY, 'entities[0]');
  refused(validEvent({ entities: ['vehicle:0'], payload: { impulseNs: 1, otherEntityId: 'vehicle:99' } }), EVENT_REASON.FOREIGN_ENTITY, 'payload.otherEntityId');
  assert.equal(seen.length, 0);
  assert.equal(bus.recentEvents().length, 0);

  // Tick is monotonic for the bus; stale setTick and old-tick events fail.
  assert.equal(bus.setTick(4).ok, false);
  assert.equal(bus.setTick(5).ok, true);
  assert.equal(bus.publish(validEvent()).ok, true);
  assert.equal(seen.length, 1);
  assert.equal(bus.setTick(6).ok, true);
  refused(validEvent({ tick: 5 }), EVENT_REASON.STALE_TICK, 'tick');
  assert.equal(bus.publish(validEvent({ eventId: 'evt-1' })).reason, EVENT_REASON.STALE_TICK);
  assert.equal(bus.publish(validEvent({ eventId: 'evt-2', tick: 6 })).ok, true);

  // Entity removal and epoch advances fence old entities and identities.
  assert.equal(bus.removeEntity('vehicle:0').ok, true);
  refused(validEvent({ eventId: 'evt-3', tick: 6, entities: ['vehicle:0'] }), EVENT_REASON.FOREIGN_ENTITY, 'entities[0]');
  assert.equal(bus.advanceWorldEpoch(2).ok, false);
  assert.equal(bus.advanceWorldEpoch(3, ['vehicle:1']).ok, true);
  refused(validEvent({ eventId: 'evt-4', tick: 6, worldEpoch: 3, entities: ['vehicle:0'] }), EVENT_REASON.FOREIGN_ENTITY, 'entities[0]');
  assert.equal(bus.publish(validEvent({
    eventId: 'evt-5',
    tick: 6,
    worldEpoch: 3,
    entities: ['vehicle:1'],
    payload: { impulseNs: 1 },
  })).ok, true);
  assert.equal(bus.advanceLearningEpoch(3).ok, false);
  assert.equal(bus.advanceLearningEpoch(4).ok, true);
  refused(validEvent({ eventId: 'evt-6', tick: 6, worldEpoch: 3 }), EVENT_REASON.FOREIGN_LEARNING_EPOCH, 'learningEpoch');

  // Pure validateEvent enforces the same context checks.
  const pureOk = validateEvent(validEvent({ tick: 7 }), {
    eventTypes: { COLLISION_TEST: COLLISION_TYPE },
    tick: 7,
    sessionId: 'session-1',
    worldEpoch: 2,
    learningEpoch: 3,
    entities: ['vehicle:0', 'vehicle:1'],
  });
  assert.equal(pureOk.ok, true);
  assert.equal(Object.isFrozen(pureOk.event), true);
  const pureStale = validateEvent(validEvent({ tick: 6 }), {
    eventTypes: { COLLISION_TEST: COLLISION_TYPE },
    tick: 7,
    sessionId: 'session-1',
    worldEpoch: 2,
    learningEpoch: 3,
    entities: ['vehicle:0', 'vehicle:1'],
  });
  assert.equal(pureStale.ok, false);
  assert.equal(pureStale.reason, EVENT_REASON.STALE_TICK);
});

test('bounded registries, logs, dedup and subscribers have finite caps', () => {
  const bus = createEventBus({
    sessionId: 'bounded',
    entities: ['vehicle:0', 'vehicle:1'],
    eventTypes: { COLLISION_TEST: COLLISION_TYPE },
    tick: 0,
    maxLog: 3,
    maxDedup: 3,
    maxEntities: 2,
    maxSubscribers: 2,
    maxEventTypes: 1,
  });
  assert.equal(bus.registerEntity('vehicle:2').ok, false);
  assert.equal(bus.registerEntity('vehicle:2').reason, EVENT_REASON.ENTITY_LIMIT);
  assert.equal(bus.stats().entityCount, 2);

  assert.throws(() => bus.defineEventType('SECOND_TYPE', { payload: {} }), RangeError);
  assert.throws(() => bus.subscribe(() => {}, { types: ['bad-type'] }), TypeError);
  assert.throws(() => bus.subscribe(() => {}, { extra: true }), TypeError);
  const unsub1 = bus.subscribe(() => { throw new Error('listener fault'); });
  const good = [];
  const unsub2 = bus.subscribe((event) => good.push(event.eventId));
  assert.throws(() => bus.subscribe(() => {}), RangeError);

  for (let index = 0; index < 6; index += 1) {
    const result = bus.publish(validEvent({
      sessionId: 'bounded',
      worldEpoch: 0,
      learningEpoch: 0,
      tick: 0,
      eventId: `evt-${index}`,
      entities: ['vehicle:0'],
      payload: { impulseNs: index },
    }));
    assert.equal(result.ok, true, `event ${index}`);
    if (index === 0) {
      assert.equal(result.delivered, 1);
      assert.equal(result.faults, 1);
      unsub1();
    } else {
      assert.equal(result.delivered, 1);
      assert.equal(result.faults, 0);
    }
  }
  const stats = bus.stats();
  assert.equal(stats.accepted, 6);
  assert.equal(stats.logSize, 3);
  assert.equal(stats.logCapacity, 3);
  assert.equal(stats.evictedEvents, 3);
  assert.equal(stats.dedupSize, 3);
  assert.equal(stats.dedupCapacity, 3);
  assert.equal(stats.listenerFaults, 1);
  assert.equal(stats.subscriberCount, 1);
  assert.deepEqual(bus.recentEvents().map((event) => event.eventId), ['evt-3', 'evt-4', 'evt-5']);
  assert.deepEqual(bus.recentEvents(2).map((event) => event.eventId), ['evt-4', 'evt-5']);
  assert.equal(bus.recentEvents(0).length, 0);
  assert.throws(() => bus.recentEvents(-1), RangeError);
  assert.deepEqual(good, ['evt-0', 'evt-1', 'evt-2', 'evt-3', 'evt-4', 'evt-5']);

  // Evicted log/dedup identities stay bounded; clear and dispose release memory.
  assert.equal(bus.reset().ok, true);
  assert.equal(bus.stats().logSize, 0);
  assert.equal(bus.stats().dedupSize, 0);
  assert.equal(bus.stats().subscriberCount, 1);
  unsub2();
  assert.equal(bus.dispose().ok, true);
  assert.equal(bus.dispose().ok, true);
  assert.equal(bus.publish(validEvent()).reason, EVENT_REASON.DISPOSED);
  assert.equal(bus.stats().disposed, true);
});

test('scheduler honors declared 120 Hz frequencies without drift and refuses stale/skipped ticks', () => {
  const scheduler = createScheduler({ startTick: 0, maxDecisionLog: 128 });
  const ticks = { hz10: [], hz20: [], hz4: [], hz1: [], hzHalf: [] };
  const contexts = [];
  assert.equal(scheduler.addPeriodicTask({
    key: 'hz10',
    frequencyHz: 10,
    run(context) { ticks.hz10.push(context.tick); contexts.push(context); },
  }).ok, true);
  assert.equal(scheduler.addPeriodicTask({ key: 'hz20', frequencyHz: 20, run(context) { ticks.hz20.push(context.tick); } }).ok, true);
  assert.equal(scheduler.addPeriodicTask({ key: 'unknown-key', frequencyHz: 4, energy: undefined, run(context) { ticks.hz4.push(context.tick); } }).ok, false);
  assert.equal(scheduler.addPeriodicTask({ key: 'hz4', periodTicks: 30, run(context) { ticks.hz4.push(context.tick); } }).ok, true);
  assert.equal(scheduler.addPeriodicTask({ key: 'hz1', periodTicks: 120, run(context) { ticks.hz1.push(context.tick); } }).ok, true);
  assert.equal(scheduler.addPeriodicTask({ key: 'hzHalf', frequencyHz: 0.5, run(context) { ticks.hzHalf.push(context.tick); } }).ok, true);
  assert.equal(scheduler.addPeriodicTask({ key: 'hz10', frequencyHz: 10, run() {} }).ok, false);
  assert.equal(scheduler.addPeriodicTask({ key: 'badHz', frequencyHz: 7, run() {} }).ok, false);
  assert.equal(scheduler.addPeriodicTask({ key: 'dupPeriod', frequencyHz: 10, periodTicks: 6, run() {} }).ok, false);

  const result = runTicks(1200, (tick) => {
    const outcome = scheduler.advance(tick);
    assert.equal(outcome.ok, true, `tick ${tick} should be accepted`);
    assert.equal(outcome.tick, tick);
  });
  assert.equal(result, 1200);
  assert.equal(scheduler.tick, 1199);
  assert.equal(scheduler.nextTick, 1200);
  assert.equal(ticks.hz10.length, 100);
  assert.equal(ticks.hz20.length, 200);
  assert.equal(ticks.hz4.length, 40);
  assert.equal(ticks.hz1.length, 10);
  assert.equal(ticks.hzHalf.length, 5);

  const expectSequence = (list, period) => {
    for (let index = 0; index < list.length; index += 1) {
      assert.equal(list[index], index * period, `sequence index ${index} period ${period}`);
    }
  };
  expectSequence(ticks.hz10, 12);
  expectSequence(ticks.hz20, 6);
  expectSequence(ticks.hz4, 30);
  expectSequence(ticks.hz1, 120);
  expectSequence(ticks.hzHalf, 240);
  assert.equal(ticks.hz10.at(-1), 1188);
  assert.equal(ticks.hzHalf.at(-1), 960);

  // Contexts are plain frozen deterministic metadata, no renderer/wall clock.
  assert.equal(Object.isFrozen(contexts[0]), true);
  assert.equal(contexts[0].kind, 'PERIODIC');
  assert.equal(contexts[0].taskKey, 'hz10');
  assert.equal(contexts[0].periodTicks, 12);
  assert.equal(contexts[0].frequencyHz, 10);
  assert.equal(contexts[0].tick, 0);
  assert.equal(contexts[0].reason, null);

  const stats = scheduler.stats();
  assert.equal(stats.ticks, 1200);
  assert.equal(stats.periodicRuns, 355);
  assert.equal(stats.decisionLogSize, 128);
  assert.equal(stats.decisionLogCapacity, 128);
  assert.equal(stats.decisionsEvicted, 355 - 128);
  assert.equal(scheduler.recentDecisions(3).length, 3);

  // Consecutive authoritative ticks only: repeat and skip are refused with
  // no callbacks and no tick mutation.
  const fresh = createScheduler({ startTick: 0 });
  const calls = [];
  fresh.addPeriodicTask({ key: 'each', frequencyHz: 120, run(context) { calls.push(context.tick); } });
  assert.equal(fresh.advance(0).ok, true);
  assert.equal(fresh.advance(0).reason, EVENT_REASON.STALE_TICK);
  assert.equal(fresh.advance(2).reason, EVENT_REASON.SKIPPED_TICK);
  assert.equal(fresh.advance(0.5).reason, EVENT_REASON.INVALID_TICK);
  assert.equal(fresh.advance(1).ok, true);
  assert.deepEqual(calls, [0, 1]);
  assert.equal(fresh.tick, 1);
  assert.equal(fresh.nextTick, 2);
});

test('scheduler distributes periodic decisions across six deterministic entity phases without drift', () => {
  const byPhase = new Map();
  for (let index = 0; index < 200 && byPhase.size < ENTITY_PHASE_COUNT; index += 1) {
    const id = `actor:${index}`;
    const phase = entityPhase(id);
    assert.equal(phase, entityPhase(id));
    assert.ok(phase >= 0 && phase < ENTITY_PHASE_COUNT);
    if (!byPhase.has(phase)) byPhase.set(phase, id);
  }
  assert.equal(byPhase.size, ENTITY_PHASE_COUNT);
  assert.throws(() => entityPhase(''), TypeError);
  assert.throws(() => phaseOffsetTicks(12, 6), RangeError);
  assert.throws(() => phaseOffsetTicks(12, 1.5), RangeError);

  const scheduler = createScheduler({ startTick: 0, maxDecisionLog: 300 });
  const runs = new Map();
  const phases = new Map();
  for (let phase = 0; phase < ENTITY_PHASE_COUNT; phase += 1) {
    const entityId = byPhase.get(phase);
    runs.set(phase, []);
    scheduler.addPeriodicTask({
      key: `decision:${entityId}`,
      entityId,
      frequencyHz: 10,
      run(context) {
        runs.get(phase).push(context.tick);
        phases.set(phase, context.phase);
        assert.equal(context.periodTicks, 12);
        assert.equal(context.frequencyHz, 10);
        assert.equal(context.kind, 'PERIODIC');
      },
    });
  }
  // No-entity tasks with the same due tick execute in lexical key order.
  const order = [];
  scheduler.addPeriodicTask({ key: 'b-task', frequencyHz: 10, run(context) { order.push(`b:${context.tick}`); } });
  scheduler.addPeriodicTask({ key: 'a-task', frequencyHz: 10, run(context) { order.push(`a:${context.tick}`); } });

  runTicks(240, (tick) => {
    assert.equal(scheduler.advance(tick).ok, true);
  });
  for (let phase = 0; phase < ENTITY_PHASE_COUNT; phase += 1) {
    const list = runs.get(phase);
    assert.equal(list.length, 20);
    for (let index = 0; index < list.length; index += 1) {
      assert.equal(list[index], phase * 2 + index * 12);
    }
    assert.equal(phases.get(phase), phase);
  }
  assert.equal(order.length, 40);
  assert.deepEqual(order.slice(0, 4), ['a:0', 'b:0', 'a:12', 'b:12']);
  assert.equal(order.filter((entry) => entry.startsWith('a:')).length, 20);
  // With 12-tick periods and six phases, phase ticks are 0,2,4,6,8,10 mod 12.
  const dueTicks = new Set();
  for (const list of runs.values()) {
    for (const tick of list) {
      assert.equal(tick % 2, 0);
      dueTicks.add(tick % 12);
    }
  }
  assert.deepEqual([...dueTicks].sort((a, b) => a - b), [0, 2, 4, 6, 8, 10]);
});

test('urgent invalidations run next tick, coalesce duplicates, respect identity fences and are bounded', () => {
  const scheduler = createScheduler({ startTick: 0, maxUrgent: 2, maxDecisionLog: 64 });
  assert.equal(scheduler.fenceEntity('vehicle:0', 1).ok, true);
  assert.equal(scheduler.fenceEntity('vehicle:1', 1).ok, true);
  assert.equal(scheduler.fenceEntity('vehicle:2', 1).ok, true);
  const order = [];
  const firstRun = (context) => {
    order.push({
      tick: context.tick,
      kind: context.kind,
      entityId: context.entityId,
      incarnation: context.incarnation,
      taskKey: context.taskKey,
      reason: context.reason,
      requestTick: context.requestTick,
    });
  };

  assert.equal(scheduler.invalidate({ entityId: 'vehicle:0', incarnation: 2, taskKey: 'decision', reason: 'STALE' }).reason, EVENT_REASON.STALE_IDENTITY);
  assert.equal(scheduler.invalidate({ entityId: 'ghost', incarnation: 1, taskKey: 'decision', reason: 'X' }).reason, EVENT_REASON.FOREIGN_ENTITY);
  const first = scheduler.invalidate({ entityId: 'vehicle:0', incarnation: 1, taskKey: 'decision', reason: 'COLLISION', run: firstRun });
  assert.equal(first.ok, true);
  assert.equal(first.coalesced, false);
  assert.equal(first.dueTick, 0);
  const duplicate = scheduler.invalidate({ entityId: 'vehicle:0', incarnation: 1, taskKey: 'decision', reason: 'COLLISION_AGAIN', run: firstRun });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.coalesced, true);
  assert.equal(duplicate.ticket, first.ticket);
  assert.equal(scheduler.stats().pendingUrgent, 1);
  assert.equal(scheduler.stats().urgentCoalesced, 1);

  // Two distinct urgent keys fill the bounded queue; another unique key is
  // refused, while coalescing into an existing key still succeeds.
  assert.equal(scheduler.invalidate({ entityId: 'vehicle:1', incarnation: 1, taskKey: 'decision', reason: 'R1', run: firstRun }).ok, true);
  assert.equal(scheduler.invalidate({ entityId: 'vehicle:2', incarnation: 1, taskKey: 'decision', reason: 'R2', run: firstRun }).reason, EVENT_REASON.URGENT_QUEUE_FULL);
  assert.equal(scheduler.invalidate({ entityId: 'vehicle:1', incarnation: 1, taskKey: 'decision', reason: 'R1', run: firstRun }).coalesced, true);
  assert.equal(scheduler.stats().urgentOverflow, 1);

  // Urgent work runs before periodic work, sorted by request tick, lexical
  // entity ID then ticket; coalesced duplicate invoked the callback once.
  scheduler.addPeriodicTask({ key: 'z-periodic', frequencyHz: 120, run(context) { order.push(`periodic:${context.tick}`); } });
  assert.equal(scheduler.advance(0).ok, true);
  assert.equal(order[0].kind, 'URGENT');
  assert.equal(order[0].entityId, 'vehicle:0');
  assert.equal(order[0].reason, 'COLLISION');
  assert.equal(order[1].entityId, 'vehicle:1');
  assert.equal(order[2], 'periodic:0');
  assert.equal(scheduler.stats().urgentRuns, 2);
  assert.equal(scheduler.stats().urgentCoalesced, 2);
  assert.equal(scheduler.stats().pendingUrgent, 0);

  // An invalidation requested during a callback targets the next tick.
  const midOrder = [];
  const ticker = createScheduler({ startTick: 0 });
  assert.equal(ticker.fenceEntity('vehicle:0', 1).ok, true);
  ticker.addPeriodicTask({
    key: 'each',
    frequencyHz: 120,
    run(context) {
      midOrder.push(`periodic:${context.tick}`);
      if (context.tick === 1) {
        const result = ticker.invalidate({
          entityId: 'vehicle:0',
          incarnation: 1,
          taskKey: 'decision',
          reason: 'MID_TICK',
          run(urgentContext) { midOrder.push(`urgent:${urgentContext.tick}:${urgentContext.reason}`); },
        });
        assert.equal(result.ok, true);
        assert.equal(result.dueTick, 2);
        midOrder.push(`scheduled-due:${result.dueTick}`);
      }
    },
  });
  assert.equal(ticker.advance(0).ok, true);
  assert.equal(ticker.advance(1).ok, true);
  assert.deepEqual(midOrder, ['periodic:0', 'periodic:1', 'scheduled-due:2']);
  assert.equal(ticker.advance(2).ok, true);
  assert.deepEqual(midOrder, [
    'periodic:0',
    'periodic:1',
    'scheduled-due:2',
    'urgent:2:MID_TICK',
    'periodic:2',
  ]);
  assert.equal(ticker.stats().urgentRuns, 1);

  // Fence change / release / epoch advance make queued invalidations stale
  // without invoking the callback.
  let staleCalls = 0;
  assert.equal(ticker.invalidate({
    entityId: 'vehicle:0',
    incarnation: 1,
    taskKey: 'decision',
    reason: 'STALE_FENCE',
    run() { staleCalls += 1; },
  }).ok, true);
  assert.equal(ticker.fenceEntity('vehicle:0', 2).ok, true);
  assert.equal(ticker.stats().pendingUrgent, 0);
  assert.equal(ticker.advance(3).ok, true);
  assert.equal(staleCalls, 0);
  assert.equal(ticker.getEntityIncarnation('vehicle:0'), 2);
  assert.equal(ticker.invalidate({ entityId: 'vehicle:0', incarnation: 1, taskKey: 'decision', reason: 'OLD' }).reason, EVENT_REASON.STALE_IDENTITY);

  assert.equal(ticker.releaseEntity('vehicle:0').ok, true);
  assert.equal(ticker.getEntityIncarnation('vehicle:0'), null);
  assert.equal(ticker.invalidate({ entityId: 'vehicle:0', incarnation: 2, taskKey: 'decision', reason: 'GONE' }).reason, EVENT_REASON.FOREIGN_ENTITY);

  assert.equal(ticker.fenceEntity('fresh', 1).ok, true);
  assert.equal(ticker.invalidate({ entityId: 'fresh', incarnation: 1, taskKey: 'decision', reason: 'EPOCH' }).ok, true);
  assert.equal(ticker.advanceWorldEpoch(1).ok, true);
  assert.equal(ticker.getEntityIncarnation('fresh'), null);
  assert.equal(ticker.advance(4).ok, true);
  assert.equal(ticker.stats().urgentRuns, 1);
  assert.ok(ticker.stats().urgentStale >= 1);
});

test('scheduler callback fault is terminal and leaves no half-applied batch state', () => {
  const scheduler = createScheduler({ startTick: 0, maxDecisionLog: 16 });
  scheduler.fenceEntity('vehicle:0', 1);
  scheduler.addPeriodicTask({ key: 'a-write-cache', frequencyHz: 120, run(context) {
    assert.equal(scheduler.setCachedDecision('staged', { tick: context.tick }, {
      entityId: 'vehicle:0',
      incarnation: 1,
    }).ok, true);
  } });
  scheduler.addPeriodicTask({ key: 'b-fault', frequencyHz: 120, run() { throw new Error('boom'); } });
  scheduler.addPeriodicTask({ key: 'c-never', frequencyHz: 120, run() { throw new Error('must not run'); } });

  // First observe fault on the initial tick; no partial decision log committed.
  const faulted = scheduler.advance(0);
  assert.equal(faulted.ok, false);
  assert.equal(faulted.reason, EVENT_REASON.CALLBACK_FAULT);
  assert.equal(faulted.fault.taskKey, 'b-fault');
  assert.equal(faulted.fault.message, 'boom');
  assert.equal(scheduler.faulted, true);
  assert.equal(scheduler.fault.message, 'boom');
  assert.equal(scheduler.tick, null);
  assert.equal(scheduler.nextTick, 0);
  assert.equal(scheduler.recentDecisions().length, 0);
  assert.equal(scheduler.readCachedDecision('staged', { entityId: 'vehicle:0', incarnation: 1 }).reason, EVENT_REASON.NO_TICK);
  assert.equal(scheduler.advance(0).reason, EVENT_REASON.FAULTED);
  assert.equal(scheduler.advance(1).reason, EVENT_REASON.FAULTED);

  // Reset clears terminal fault/log/cache/counters; removing the faulty task
  // allows a clean deterministic run.
  assert.equal(scheduler.removePeriodicTask('b-fault').ok, true);
  assert.equal(scheduler.removePeriodicTask('c-never').ok, true);
  assert.equal(scheduler.reset({ tick: 0 }).ok, true);
  assert.equal(scheduler.faulted, false);
  assert.equal(scheduler.fault, null);
  assert.equal(scheduler.stats().callbackFaults, 0);
  assert.equal(scheduler.stats().cacheSize, 0);
  assert.equal(scheduler.fenceEntity('vehicle:0', 1).ok, true);
  assert.equal(scheduler.advance(0).ok, true);
  assert.equal(scheduler.tick, 0);
  assert.equal(scheduler.recentDecisions().length, 1);
  const cached = scheduler.readCachedDecision('staged', { entityId: 'vehicle:0', incarnation: 1 });
  assert.equal(cached.ok, true);
  assert.deepEqual(cached.value, { tick: 0 });

  // A later fault after a committed tick keeps the committed cache/tick and
  // discards only staged writes from the failing batch.
  scheduler.addPeriodicTask({ key: 'b-fault-2', frequencyHz: 120, run(context) {
    if (context.tick === 1) throw new Error('boom-2');
  } });
  const failedSecond = scheduler.advance(1);
  assert.equal(failedSecond.ok, false);
  assert.equal(failedSecond.reason, EVENT_REASON.CALLBACK_FAULT);
  assert.equal(failedSecond.fault.message, 'boom-2');
  assert.equal(scheduler.tick, 0);
  assert.equal(scheduler.nextTick, 1);
  assert.equal(scheduler.recentDecisions().length, 1);
  assert.equal(scheduler.readCachedDecision('staged', { entityId: 'vehicle:0', incarnation: 1 }).value.tick, 0);
  assert.equal(scheduler.stats().callbackFaults, 1);
});

test('decision cache enforces inclusive 6-tick age, identity fencing, eviction and scope invalidation', () => {
  const scheduler = createScheduler({ startTick: 0, maxCacheEntries: 8, maxDecisionLog: 32 });
  assert.equal(scheduler.setCachedDecision('before-tick', 1).reason, EVENT_REASON.NO_TICK);
  assert.equal(scheduler.advance(0).ok, true);
  assert.equal(scheduler.fenceEntity('vehicle:0', 1).ok, true);
  const original = { value: 10, nested: [1, 2] };
  const written = scheduler.setCachedDecision('d0', original, { entityId: 'vehicle:0', incarnation: 1 });
  assert.equal(written.ok, true);
  original.nested.push(3);
  const hit0 = scheduler.readCachedDecision('d0', { entityId: 'vehicle:0', incarnation: 1 });
  assert.equal(hit0.ok, true);
  assert.equal(hit0.age, 0);
  assert.deepEqual(hit0.value, { nested: [1, 2], value: 10 });
  assert.equal(Object.isFrozen(hit0.value), true);
  assert.equal(Object.isFrozen(hit0.value.nested), true);
  assert.equal(scheduler.getCachedDecision('d0', { entityId: 'vehicle:0', incarnation: 1 }).value, 10);

  // Wrong identity/missing identity cannot read entity-bound entries; global
  // entries require global reads.
  assert.equal(scheduler.readCachedDecision('d0').reason, EVENT_REASON.STALE_IDENTITY);
  assert.equal(scheduler.readCachedDecision('d0', { entityId: 'vehicle:0', incarnation: 2 }).reason, EVENT_REASON.STALE_IDENTITY);
  assert.equal(scheduler.setCachedDecision('global', { ok: true }).ok, true);
  assert.equal(scheduler.readCachedDecision('global').ok, true);
  assert.equal(scheduler.readCachedDecision('global', { entityId: 'vehicle:0', incarnation: 1 }).reason, EVENT_REASON.STALE_IDENTITY);
  assert.equal(scheduler.readCachedDecision('missing').reason, EVENT_REASON.CACHE_MISS);

  // Inclusive age: written at tick 0 is valid at tick 6, stale at tick 7.
  for (let tick = 1; tick <= 6; tick += 1) {
    assert.equal(scheduler.advance(tick).ok, true);
  }
  const hit6 = scheduler.readCachedDecision('d0', { entityId: 'vehicle:0', incarnation: 1 });
  assert.equal(hit6.ok, true);
  assert.equal(hit6.age, 6);
  assert.equal(scheduler.advance(7).ok, true);
  const stale7 = scheduler.readCachedDecision('d0', { entityId: 'vehicle:0', incarnation: 1 });
  assert.equal(stale7.ok, false);
  assert.equal(stale7.reason, EVENT_REASON.STALE_TICK);
  assert.equal(scheduler.getCachedDecision('d0', { entityId: 'vehicle:0', incarnation: 1 }), null);
  assert.equal(scheduler.stats().cacheExpired, 1);

  // Stricter maxAgeTicks is honored.
  assert.equal(scheduler.setCachedDecision('short', { a: 1 }, { maxAgeTicks: 2 }).ok, true);
  assert.equal(scheduler.advance(8).ok, true);
  assert.equal(scheduler.readCachedDecision('short', { maxAgeTicks: 2 }).ok, true);
  assert.equal(scheduler.advance(9).ok, true);
  assert.equal(scheduler.advance(10).ok, true);
  const shortExpired = scheduler.readCachedDecision('short', { maxAgeTicks: 2 });
  assert.equal(shortExpired.ok, false);
  assert.equal(shortExpired.reason, EVENT_REASON.STALE_TICK);

  // Explicit cache eviction with a small bounded capacity (FIFO oldest write).
  const bounded = createScheduler({ startTick: 0, maxCacheEntries: 2 });
  assert.equal(bounded.advance(0).ok, true);
  assert.equal(bounded.setCachedDecision('k1', 1).ok, true);
  assert.equal(bounded.setCachedDecision('k2', 2).ok, true);
  assert.equal(bounded.setCachedDecision('k3', 3).ok, true);
  assert.ok(bounded.stats().cacheSize <= 2);
  assert.equal(bounded.stats().cacheEvictions, 1);
  assert.equal(bounded.readCachedDecision('k1').reason, EVENT_REASON.CACHE_MISS);
  assert.equal(bounded.readCachedDecision('k2').ok, true);
  assert.equal(bounded.readCachedDecision('k3').ok, true);
  assert.equal(bounded.dispose().ok, true);

  // Invalidation request removes the cached decision immediately.
  assert.equal(scheduler.setCachedDecision('ev', { v: 1 }, { entityId: 'vehicle:0', incarnation: 1 }).ok, true);
  assert.equal(scheduler.readCachedDecision('ev', { entityId: 'vehicle:0', incarnation: 1 }).ok, true);
  assert.equal(scheduler.invalidate({ entityId: 'vehicle:0', incarnation: 1, taskKey: 'decision', reason: 'HIT' }).ok, true);
  assert.equal(scheduler.readCachedDecision('ev', { entityId: 'vehicle:0', incarnation: 1 }).reason, EVENT_REASON.CACHE_MISS);
  assert.equal(scheduler.advance(11).ok, true);

  // Identity replacement invalidates old entries and fences old identities.
  assert.equal(scheduler.setCachedDecision('old-inc', 5, { entityId: 'vehicle:0', incarnation: 1 }).ok, true);
  assert.equal(scheduler.fenceEntity('vehicle:0', 2).ok, true);
  assert.equal(scheduler.readCachedDecision('old-inc', { entityId: 'vehicle:0', incarnation: 1 }).reason, EVENT_REASON.CACHE_MISS);
  assert.equal(scheduler.setCachedDecision('new-inc', 6, { entityId: 'vehicle:0', incarnation: 1 }).reason, EVENT_REASON.STALE_IDENTITY);
  assert.equal(scheduler.setCachedDecision('new-inc', 6, { entityId: 'vehicle:0', incarnation: 2 }).ok, true);

  // Learning epoch change clears cache/fences/pending invalidation scope.
  assert.equal(scheduler.advanceLearningEpoch(1).ok, true);
  assert.equal(scheduler.readCachedDecision('new-inc', { entityId: 'vehicle:0', incarnation: 2 }).reason, EVENT_REASON.CACHE_MISS);
  assert.equal(scheduler.getEntityIncarnation('vehicle:0'), null);
  assert.equal(scheduler.advance(12).ok, true);

  // Invalid cache values are rejected atomically before mutation.
  const before = scheduler.stats().cacheSize;
  const cyclic = {};
  cyclic.self = cyclic;
  assert.equal(scheduler.setCachedDecision('bad-key', () => 1).ok, false);
  assert.equal(scheduler.setCachedDecision('cyclic', cyclic).ok, false);
  assert.equal(scheduler.setCachedDecision('nan', Number.NaN).ok, false);
  assert.equal(scheduler.setCachedDecision('undef', { value: undefined }).ok, false);
  assert.equal(scheduler.setCachedDecision('', 1).ok, false);
  assert.equal(scheduler.setCachedDecision('over', 'x'.repeat(EVENT_LIMITS.maxDecisionValueStringLength + 1)).ok, false);
  assert.equal(scheduler.setCachedDecision('badAge', 1, { maxAgeTicks: CONTEXT_CACHE_TICKS + 1 }).ok, false);
  assert.equal(scheduler.stats().cacheSize, before);

  assert.equal(scheduler.dispose().ok, true);
  assert.equal(scheduler.dispose().ok, true);
  assert.equal(scheduler.stats().cacheSize, 0);
  assert.equal(scheduler.setCachedDecision('after', 1).reason, EVENT_REASON.DISPOSED);
  assert.equal(scheduler.advance(13).reason, EVENT_REASON.DISPOSED);
  assert.equal(scheduler.readCachedDecision('after').reason, EVENT_REASON.DISPOSED);
});

test('scheduler syncs the event bus tick and refuses mismatched scope ticks without callbacks', () => {
  const bus = makeBus({ tick: 0, worldEpoch: 0, learningEpoch: 0 });
  const scheduler = createScheduler({ bus, startTick: 0 });
  let runs = 0;
  scheduler.addPeriodicTask({ key: 'publish', frequencyHz: 120, run(context) {
    runs += 1;
    const published = bus.publish(validEvent({
      eventId: `sched:${context.tick}`,
      tick: context.tick,
      worldEpoch: 0,
      learningEpoch: 0,
      sessionId: 'session-1',
      entities: ['vehicle:0'],
      payload: { impulseNs: context.tick },
    }));
    assert.equal(published.ok, true);
  } });
  assert.equal(scheduler.advance(0).ok, true);
  assert.equal(bus.tick, 0);
  assert.equal(runs, 1);
  assert.equal(bus.recentEvents().length, 1);
  assert.equal(bus.recentEvents()[0].tick, 0);

  // Skipped scheduler tick does not run callbacks; next consecutive tick works.
  assert.equal(scheduler.advance(2).reason, EVENT_REASON.SKIPPED_TICK);
  assert.equal(runs, 1);
  assert.equal(scheduler.advance(1).ok, true);
  assert.equal(runs, 2);
  assert.equal(bus.tick, 1);

  // Stale event against authoritative bus tick is refused.
  assert.equal(bus.publish(validEvent({
    eventId: 'stale-after-tick',
    tick: 0,
    worldEpoch: 0,
    learningEpoch: 0,
    entities: ['vehicle:0'],
    payload: { impulseNs: 1 },
  })).reason, EVENT_REASON.STALE_TICK);

  // If the bus tick jumped ahead, the scheduler cannot rewind it.
  assert.equal(bus.setTick(5).ok, true);
  const mismatch = scheduler.advance(2);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, EVENT_REASON.SCOPE_TICK_MISMATCH);
  assert.equal(mismatch.detail, EVENT_REASON.STALE_TICK);
  assert.equal(runs, 2);
  assert.equal(scheduler.nextTick, 2);
});

function replayScenario(seed) {
  const fx = createFixture({
    seed,
    data: { observed: [], cacheHits: [], refused: [] },
  });
  const bus = createEventBus({
    sessionId: 'replay-session',
    worldEpoch: 4,
    learningEpoch: 2,
    tick: 0,
    entities: ['vehicle:0', 'vehicle:1', 'vehicle:2'],
    eventTypes: { COLLISION_TEST: COLLISION_TYPE },
    maxLog: 64,
    maxDedup: 128,
    maxSubscribers: 8,
  });
  bus.subscribe((event) => fx.data.observed.push(canonicalClone(event)));
  const scheduler = createScheduler({ bus, startTick: 0, maxDecisionLog: 128, maxCacheEntries: 32 });
  for (const id of ['vehicle:0', 'vehicle:1', 'vehicle:2']) {
    assert.equal(scheduler.fenceEntity(id, 1).ok, true);
  }
  for (const entityId of ['vehicle:0', 'vehicle:1', 'vehicle:2']) {
    scheduler.addPeriodicTask({
      key: `decision:${entityId}`,
      entityId,
      frequencyHz: 10,
      run(context) {
        const cached = scheduler.readCachedDecision(`decision:${entityId}`, {
          entityId,
          incarnation: 1,
        });
        fx.data.cacheHits.push({
          tick: context.tick,
          entityId,
          hit: cached.ok,
          previousTick: cached.ok ? cached.tick : null,
        });
        const score = Math.round((context.tick * 0.5 + fx.rng.next() * 100) * 1000) / 1000;
        const cacheResult = scheduler.setCachedDecision(`decision:${entityId}`, {
          score,
          actor: entityId,
        }, { entityId, incarnation: 1 });
        assert.equal(cacheResult.ok, true);
        const published = bus.publish({
          version: EVENT_VERSION,
          eventId: `decision:${entityId}:${context.tick}`,
          type: 'COLLISION_TEST',
          tick: context.tick,
          sessionId: 'replay-session',
          worldEpoch: 4,
          learningEpoch: 2,
          entities: [entityId],
          payload: {
            impulseNs: Math.round(score * 100) / 100,
            note: `t${context.tick}`,
            meta: { ordinal: (context.tick + Number(entityId.slice(-1))) % 10 },
          },
        });
        if (!published.ok) {
          fx.data.refused.push({ where: 'periodic', reason: published.reason, tick: context.tick });
        }
      },
    });
  }

  fx.advance(180, ({ tick, rng, data }) => {
    const outcome = scheduler.advance(tick);
    assert.equal(outcome.ok, true, `scenario tick ${tick}`);
    if (tick % 23 === 0) {
      const entityId = ['vehicle:0', 'vehicle:1', 'vehicle:2'][rng.int(1, 3) - 1];
      const invalid = bus.publish({
        version: EVENT_VERSION,
        eventId: `stale:${entityId}:${tick}`,
        type: 'COLLISION_TEST',
        tick: tick - 1,
        sessionId: 'replay-session',
        worldEpoch: 4,
        learningEpoch: 2,
        entities: [entityId],
        payload: { impulseNs: 1 },
      });
      data.refused.push({ where: 'input', reason: invalid.reason, tick });
    }
    if (rng.bool(0.14)) {
      const entityId = ['vehicle:0', 'vehicle:1', 'vehicle:2'][rng.int(1, 3) - 1];
      const requested = scheduler.invalidate({
        entityId,
        incarnation: 1,
        taskKey: 'decision',
        reason: 'SEEDED_INVALIDATION',
        run(context) {
          const published = bus.publish({
            version: EVENT_VERSION,
            eventId: `urgent:${entityId}:${context.tick}`,
            type: 'COLLISION_TEST',
            tick: context.tick,
            sessionId: 'replay-session',
            worldEpoch: 4,
            learningEpoch: 2,
            entities: [entityId],
            payload: { impulseNs: 7, tags: ['a'] },
          });
          if (!published.ok) {
            data.refused.push({ where: 'urgent', reason: published.reason, tick: context.tick });
          }
        },
      });
      if (!requested.ok) data.refused.push({ where: 'request', reason: requested.reason, tick });
    }
  });

  const schedulerStats = scheduler.stats();
  const busStats = bus.stats();
  return {
    observed: fx.data.observed,
    cacheHits: fx.data.cacheHits,
    refused: fx.data.refused,
    recentDecisions: scheduler.recentDecisions(),
    events: bus.recentEvents(),
    schedulerStats,
    busStats,
    schedulerTick: scheduler.tick,
    busTick: bus.tick,
  };
}

test('two runs with the same seeds, ticks and inputs produce identical events and decisions', () => {
  const first = replayScenario('events-replay-289');
  const second = replayScenario('events-replay-289');
  assertCanonicalEqual(first, second);
  assert.ok(first.observed.length > 0, 'scenario should produce validated events');
  assert.ok(first.recentDecisions.length > 0, 'scenario should produce decisions');
  assert.equal(first.schedulerTick, 179);
  assert.equal(first.busTick, 179);
  assert.equal(first.schedulerStats.ticks, 180);
  assert.ok(first.schedulerStats.periodicRuns >= 45);
  assert.equal(first.busStats.accepted, first.observed.length);
  assert.equal(first.observed.length, first.schedulerStats.periodicRuns + first.schedulerStats.urgentRuns);
  assert.equal(first.recentDecisions.length, first.schedulerStats.decisionLogSize);
  assert.notDeepEqual(first.cacheHits, []);
  assert.ok(first.observed.every((event) => event.tick >= 0 && event.tick < 180));
  assert.ok(first.refused.some((entry) => entry.reason === EVENT_REASON.STALE_TICK));
  assert.ok(first.schedulerStats.decisionLogSize <= first.schedulerStats.decisionLogCapacity);
  assert.ok(first.busStats.logSize <= first.busStats.logCapacity);
  assert.ok(first.busStats.logSize > 0);
  assert.ok(first.busStats.dedupSize <= first.busStats.dedupCapacity);

  const replay = assertDeterministic(() => replayScenario('events-replay-289'));
  assertCanonicalEqual(replay, first);

  const other = replayScenario('events-replay-other');
  assert.ok(!canonicalEqual(first.observed, other.observed));
  assertCanonicalEqual(other, replayScenario('events-replay-other'));
});

test('event module source has no wall-clock, DOM, renderer or unseeded randomness dependency', async () => {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const source = await readFile(join(root, 'src', 'sim', 'events.js'), 'utf8');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const pattern of [
    /\bDate\b/,
    /\bperformance\b/,
    /\bwindow\b/,
    /\bdocument\b/,
    /\brequestAnimationFrame\b/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /Math\.random/,
    /\bTHREE\b/,
  ]) {
    assert.equal(pattern.test(code), false, `source must not contain ${pattern}`);
  }
  assert.equal(/^\s*import\s/m.test(code), false, 'event module should remain import-free');
});
