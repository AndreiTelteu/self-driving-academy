/**
 * Self-tests for the deterministic test harness helpers (PBI 288).
 *
 * Exercises seeded PRNGs, fixed 120 Hz tick stepping, canonical comparison,
 * float tolerances and scene-free fixtures without DOM, network or wall clock.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FIXED_DT,
  TICK_HZ,
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalClone,
  canonicalEqual,
  canonicalJSON,
  createFixture,
  createRng,
  createStepper,
  hashSeed,
  nearlyEqual,
  runTicks,
} from './helpers/index.mjs';

test('seeded PRNG is explicit and reproducible', () => {
  assert.throws(() => createRng(), TypeError);
  assert.throws(() => createRng(Number.NaN), TypeError);
  assert.throws(() => createRng(Number.POSITIVE_INFINITY), TypeError);

  const a = createRng(42);
  const b = createRng(42);
  const first = Array.from({ length: 8 }, () => a.next());
  const second = Array.from({ length: 8 }, () => b.next());
  assert.deepEqual(first, second);
  for (const value of first) assert.ok(value >= 0 && value < 1);

  const c = createRng(42);
  const replay = Array.from({ length: 8 }, () => c.next());
  assert.deepEqual(replay, first);

  const other = createRng(43);
  assert.notDeepEqual(Array.from({ length: 8 }, () => other.next()), first);

  assert.equal(hashSeed('events:1'), hashSeed('events:1'));
  assert.notEqual(hashSeed('events:1'), hashSeed('events:2'));
});

test('seeded PRNG ranges, shuffle and forks stay deterministic', () => {
  const rngA = createRng('ranges');
  const rngB = createRng('ranges');
  const intsA = Array.from({ length: 60 }, () => rngA.int(-2, 5));
  const intsB = Array.from({ length: 60 }, () => rngB.int(-2, 5));
  assert.deepEqual(intsA, intsB);
  for (const n of intsA) assert.ok(Number.isInteger(n) && n >= -2 && n <= 5);
  assert.throws(() => rngA.int(5, 2), RangeError);
  assert.throws(() => rngA.int(0.5, 2), TypeError);

  const boolRng = createRng('bool');
  assert.equal(boolRng.bool(0), false);
  assert.equal(boolRng.bool(1), true);

  const source = [1, 2, 3, 4, 5];
  const shuffledA = createRng('shuffle').shuffle(source);
  const shuffledB = createRng('shuffle').shuffle(source);
  assert.deepEqual(shuffledA, shuffledB);
  assert.deepEqual([...shuffledA].sort((x, y) => x - y), source);
  assert.deepEqual(source, [1, 2, 3, 4, 5]);

  const pickRng = createRng(7);
  for (let i = 0; i < 30; i++) {
    assert.ok(['a', 'b', 'c'].includes(pickRng.pick(['a', 'b', 'c'])));
  }
  assert.throws(() => pickRng.pick([]), RangeError);

  const childA = createRng('fork').fork('taxi-1');
  const childB = createRng('fork').fork('taxi-1');
  const childC = createRng('fork').fork('taxi-2');
  const seqA = Array.from({ length: 4 }, () => childA.next());
  const seqB = Array.from({ length: 4 }, () => childB.next());
  const seqC = Array.from({ length: 4 }, () => childC.next());
  assert.deepEqual(seqA, seqB);
  assert.notDeepEqual(seqA, seqC);
});

test('fixed 120 Hz tick helper steps exact fixed dt', () => {
  assert.equal(TICK_HZ, 120);
  assert.equal(FIXED_DT, 1 / 120);

  const seen = [];
  const stepper = createStepper();
  const end = stepper.advance(120, (tick, dt, time) => {
    seen.push({ tick, dt, time });
  });
  assert.equal(end, 120);
  assert.equal(stepper.tick, 120);
  assertClose(stepper.time, 1, 1e-12);
  assert.equal(seen.length, 120);
  seen.forEach((entry, index) => {
    assert.equal(entry.tick, index);
    assert.equal(entry.dt, FIXED_DT);
    assertClose(entry.time, index * FIXED_DT, 1e-12);
  });

  const ticks = [];
  const next = runTicks(3, (tick, dt) => {
    ticks.push([tick, dt]);
  }, { tick: 5 });
  assert.equal(next, 8);
  assert.deepEqual(ticks.map(([tick]) => tick), [5, 6, 7]);
  assert.ok(ticks.every(([, dt]) => dt === FIXED_DT));

  assert.throws(() => stepper.advance(-1), RangeError);
  assert.throws(() => createStepper({ tick: 1.5 }), RangeError);
  assert.throws(() => runTicks(1, null), TypeError);
});

test('canonical JSON sorts keys, normalizes numbers and rejects unsupported values', () => {
  const value = { b: 1, a: { d: [2, 1], c: -0 }, skip: undefined, z: null, f: 1.5 };
  assert.equal(canonicalJSON(value), '{"a":{"c":0,"d":[2,1]},"b":1,"f":1.5,"z":null}');
  assert.ok(canonicalEqual({ b: 1, a: 2 }, { a: 2, b: 1 }));
  assert.ok(!canonicalEqual({ a: [1, 2] }, { a: [2, 1] }));

  assert.throws(() => canonicalJSON({ n: Number.NaN }), TypeError);
  assert.throws(() => canonicalJSON({ n: Number.POSITIVE_INFINITY }), TypeError);
  assert.throws(() => canonicalJSON({ fn: () => 1 }), TypeError);
  assert.throws(() => canonicalJSON([undefined]), TypeError);
  assert.throws(() => canonicalJSON(undefined), TypeError);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalJSON(cyclic), TypeError);
  class Thing {
    constructor() {
      this.x = 1;
    }
  }
  assert.throws(() => canonicalJSON(new Thing()), TypeError);

  const source = { list: [1, { b: 2, a: 1 }] };
  const copy = canonicalClone(source);
  assert.deepEqual(copy, { list: [1, { a: 1, b: 2 }] });
  copy.list[1].a = 99;
  assert.equal(source.list[1].a, 1);
});

test('float comparisons use deterministic tolerances', () => {
  assert.ok(nearlyEqual(1, 1 + 5e-10));
  assert.ok(!nearlyEqual(1, 1 + 2e-9));
  assert.ok(nearlyEqual(1, 1 + 2e-9, { rel: 1e-8 }));
  assert.ok(nearlyEqual(1, 1 + 2e-9, 5e-9));
  assert.ok(!nearlyEqual(Number.NaN, Number.NaN));
  assert.ok(nearlyEqual(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY));
  assert.ok(!nearlyEqual(Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY));
  assert.throws(() => nearlyEqual('1', 1), TypeError);
  assert.throws(() => nearlyEqual(1, 2, -1), RangeError);

  assertClose(0.1 + 0.2, 0.3, 1e-12);
  assert.throws(() => assertClose(1, 1.1), /expected/);
  assert.throws(() => assertCanonicalEqual({ a: 1 }, { a: 2 }), /canonical mismatch/);

  const replay = assertDeterministic(() => {
    const rng = createRng('replay');
    return { first: rng.next(), second: rng.next() };
  });
  assert.equal(typeof replay.first, 'number');
  let calls = 0;
  assert.throws(() => assertDeterministic(() => ({ call: ++calls })), /must be deterministic/);
});

test('scene-free fixture provides isolated seed, 120 Hz ticks and snapshots', () => {
  const buildData = () => ({ hits: [], state: { speed: 0 } });
  const run = () => {
    const fx = createFixture({ seed: 'fixture-1', data: buildData() });
    const sampled = [];
    const end = fx.advance(120, ({ tick, dt, rng, data }) => {
      data.state.speed += rng.float(0, 1) * dt;
      if (tick % 30 === 0) {
        sampled.push(tick);
        data.hits.push({ tick, value: rng.int(0, 9) });
      }
    });
    return {
      end,
      sampled,
      tick: fx.tick,
      time: fx.time,
      snapshot: fx.snapshot(),
    };
  };

  const first = run();
  const second = run();
  assertCanonicalEqual(first, second);
  assert.equal(first.end, 120);
  assert.equal(first.tick, 120);
  assert.deepEqual(first.sampled, [0, 30, 60, 90]);
  assertClose(first.time, 1, 1e-12);
  assert.equal(first.snapshot.hits.length, 4);

  const fx = createFixture({ seed: 9, data: { list: [1] } });
  assert.equal(fx.tick, 0);
  const clone = fx.clone();
  clone.list.push(2);
  assert.deepEqual(fx.data.list, [1]);
  const snap = fx.snapshot();
  fx.data.list.push(3);
  assert.deepEqual(snap.list, [1]);
  assert.throws(() => createFixture({ seed: null }), TypeError);
  assert.throws(() => createFixture({ data: [] }), TypeError);
});
