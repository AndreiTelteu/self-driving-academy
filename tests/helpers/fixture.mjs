/**
 * Scene-free fixture helper for deterministic tests.
 *
 * `createFixture({ seed, tick, dt, data })` returns an isolated context with
 * an explicit seeded PRNG, a fixed 120 Hz tick stepper, mutable plain `data`
 * and canonical snapshot/clone helpers. It never touches the DOM, renderer,
 * network or wall clock.
 */
import { canonicalClone } from './canonical.mjs';
import { createRng } from './random.mjs';
import { createStepper, FIXED_DT } from './tick.mjs';

/**
 * Create a scene-free fixture.
 *
 * - `seed` defaults to `'fixture'` (override with a number or string).
 * - `tick` starts at 0 and advances with `fixture.advance(count, onTick)`.
 * - `onTick` receives `{ tick, dt, time, rng, data }` once per fixed tick.
 * - `fixture.snapshot(value = data)` / `fixture.clone(value = data)` return
 *   canonical deep copies so assertions cannot be polluted by later mutation.
 */
export function createFixture({ seed = 'fixture', tick = 0, dt = FIXED_DT, data = {} } = {}) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new TypeError('fixture data must be an object');
  }
  const rng = createRng(seed);
  const stepper = createStepper({ tick, dt });

  return {
    seed,
    rng,
    data,
    clock: stepper,
    get tick() {
      return stepper.tick;
    },
    get time() {
      return stepper.time;
    },
    advance(count = 1, onTick) {
      if (onTick !== undefined && typeof onTick !== 'function') {
        throw new TypeError('onTick must be a function');
      }
      return stepper.advance(count, onTick
        ? (currentTick, stepDt, time) => onTick({ tick: currentTick, dt: stepDt, time, rng, data })
        : undefined);
    },
    snapshot(value = data) {
      return canonicalClone(value);
    },
    clone(value = data) {
      return canonicalClone(value);
    },
  };
}
