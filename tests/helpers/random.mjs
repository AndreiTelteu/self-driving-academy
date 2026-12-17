/**
 * Explicit seeded PRNG for deterministic, scene-free tests.
 *
 * Seeding hashes a finite number or a string with FNV-1a (32-bit) and feeds a
 * mulberry32 generator. Nothing here reads unseeded randomness, the wall
 * clock, the DOM or the network. The same seed always produces the same
 * sequence.
 */

const UINT32 = 4294967296;

/**
 * Hash an explicit seed (finite number or string) to an unsigned 32-bit value.
 * Deterministic across runs and platforms; does not use locale-sensitive APIs.
 */
export function hashSeed(seed) {
  if (typeof seed === 'number') {
    if (!Number.isFinite(seed)) throw new TypeError('seed must be a finite number or string');
    return seed >>> 0;
  }
  if (typeof seed !== 'string') throw new TypeError('seed must be a finite number or string');
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Create a deterministic PRNG from an explicit seed.
 *
 * Returns `{ next, nextUint32, float, int, bool, pick, shuffle, fork }`:
 * - `next()` -> float in [0, 1)
 * - `nextUint32()` -> unsigned 32-bit integer
 * - `float(min = 0, max = 1)` -> float in [min, max)
 * - `int(min, max)` -> unbiased integer in [min, max] inclusive
 * - `bool(probability = 0.5)`
 * - `pick(items)` / `shuffle(items)` (shuffle returns a new array)
 * - `fork(label)` -> independent deterministic child stream (consumes one draw from the parent)
 */
export function createRng(seed) {
  const base = hashSeed(seed);
  let state = base;

  const nextUint32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };

  const next = () => nextUint32() / UINT32;

  const float = (min = 0, max = 1) => {
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      throw new TypeError('float bounds must be finite numbers');
    }
    if (max < min) throw new RangeError('float max must be >= min');
    return min + (max - min) * next();
  };

  const int = (min, max) => {
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max)) {
      throw new TypeError('int bounds must be safe integers');
    }
    if (max < min) throw new RangeError('int max must be >= min');
    const span = max - min + 1;
    if (!Number.isSafeInteger(span) || span > UINT32) {
      throw new RangeError('int range must fit in 32 bits');
    }
    const limit = Math.floor(UINT32 / span) * span;
    let value;
    do {
      value = nextUint32();
    } while (value >= limit);
    return min + (value % span);
  };

  const bool = (probability = 0.5) => {
    if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
      throw new RangeError('probability must be between 0 and 1');
    }
    return next() < probability;
  };

  const pick = (items) => {
    if (!Array.isArray(items) || items.length === 0) {
      throw new RangeError('pick expects a non-empty array');
    }
    return items[int(0, items.length - 1)];
  };

  const shuffle = (items) => {
    if (!Array.isArray(items)) throw new TypeError('shuffle expects an array');
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = int(0, i);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };

  const fork = (label = '') => {
    const token = nextUint32();
    return createRng(`${base.toString(16)}:${String(label)}:${token.toString(16)}`);
  };

  return Object.freeze({ next, nextUint32, float, int, bool, pick, shuffle, fork });
}
