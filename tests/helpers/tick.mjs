/**
 * Fixed 120 Hz tick stepping for deterministic simulations.
 *
 * No wall clock, timers, DOM or renderer are used. Callers choose explicit
 * tick counts; each tick advances by `FIXED_DT` (1 / 120 seconds).
 */

export const TICK_HZ = 120;
export const FIXED_DT = 1 / TICK_HZ;

function validateCount(count, name = 'count') {
  if (!Number.isInteger(count) || count < 0) {
    throw new RangeError(`${name} must be a non-negative integer`);
  }
  return count;
}

/**
 * Create a fixed-step tick stepper.
 *
 * `createStepper({ tick = 0, dt = FIXED_DT, onTick } = {})`
 * - `stepper.tick` is the current tick index (starts at `tick`).
 * - `stepper.time` is `tick * dt` seconds.
 * - `stepper.advance(count = 1, hook = onTick)` runs `count` ticks; before
 *   each increment it calls `hook(tick, dt, time)` with the tick being
 *   executed (starting at the current tick). Returns the new tick index.
 */
export function createStepper({ tick = 0, dt = FIXED_DT, onTick } = {}) {
  if (!Number.isInteger(tick) || tick < 0) {
    throw new RangeError('tick must be a non-negative integer');
  }
  if (!Number.isFinite(dt) || dt <= 0) {
    throw new RangeError('dt must be a positive finite number');
  }
  if (onTick !== undefined && typeof onTick !== 'function') {
    throw new TypeError('onTick must be a function');
  }
  let current = tick;
  return {
    dt,
    get tick() {
      return current;
    },
    get time() {
      return current * dt;
    },
    advance(count = 1, hook = onTick) {
      validateCount(count);
      if (hook !== undefined && typeof hook !== 'function') {
        throw new TypeError('hook must be a function');
      }
      for (let i = 0; i < count; i++) {
        if (hook) hook(current, dt, current * dt);
        current += 1;
      }
      return current;
    },
  };
}

/**
 * Run `count` ticks from an explicit starting tick using the fixed 120 Hz step.
 *
 * Calls `onTick(tick, dt, time)` for `count` ticks and returns the next tick
 * index. Equivalent to `createStepper({ tick, dt }).advance(count, onTick)`.
 */
export function runTicks(count, onTick, { tick = 0, dt = FIXED_DT } = {}) {
  if (typeof onTick !== 'function') throw new TypeError('onTick must be a function');
  const stepper = createStepper({ tick, dt });
  return stepper.advance(count, onTick);
}
