/**
 * Replay test for a pure/scene-free simulation scenario (PBI 288).
 *
 * Uses the real 120 Hz vehicle model with explicit seeds and fixed ticks; the
 * same scenario run twice must produce byte-identical canonical snapshots.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDriver } from '../src/sim/driver.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalEqual,
  createFixture,
} from './helpers/index.mjs';

function driveScenario(seed) {
  const fx = createFixture({ seed, data: { samples: [] } });
  const driver = createDriver(0);
  driver.reset(-3, 68, 0);
  fx.advance(240, ({ tick, dt, rng, data }) => {
    const inputs = {
      gas: tick < 180 ? 0.5 + rng.float(0, 0.35) : 0,
      brake: tick >= 180 ? 0.45 : 0,
      turn: Math.sin(tick * 0.03) * 0.2 + rng.float(-0.05, 0.05),
      handbrake: false,
    };
    driver.step(dt, inputs, 0.35);
    if ((tick + 1) % 30 === 0) {
      const { x, z, yaw, speed, gear, rpm } = driver.state;
      data.samples.push({ tick: tick + 1, x, z, yaw, speed, gear, rpm });
    }
  });
  return fx.snapshot();
}

test('same seed and fixed 120 Hz ticks reproduce identical pure-domain results', () => {
  const first = driveScenario('driver-replay-288');
  const second = driveScenario('driver-replay-288');
  assertCanonicalEqual(first, second);
  assert.equal(first.samples.length, 8);
  for (const sample of first.samples) {
    for (const key of ['x', 'z', 'yaw', 'speed', 'rpm']) {
      assert.ok(Number.isFinite(sample[key]), `${key} should stay finite`);
    }
  }
  assert.ok(first.samples.at(-1).speed > 0.5, 'car should be moving forward');
  const replay = assertDeterministic(() => driveScenario('driver-replay-288'));
  assertCanonicalEqual(replay, first);
});

test('different explicit seeds produce different deterministic scenarios', () => {
  const a = driveScenario('driver-seed-a');
  const b = driveScenario('driver-seed-b');
  assert.ok(!canonicalEqual(a, b));
  assertCanonicalEqual(a, driveScenario('driver-seed-a'));
  assertCanonicalEqual(b, driveScenario('driver-seed-b'));
});
