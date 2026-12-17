/**
 * Deterministic per-opportunity sampling helpers for traffic policies (PBI 305).
 *
 * Contract: `deriveOpportunitySeed(vehicleSeed, opportunityKey)` derives a
 * stable uint32 seed from a validated uint32 vehicle seed and a bounded
 * opportunity key (at most 8192 UTF-16 code units). `randomUnit(seed,
 * sampleKey, sampleIndex)` returns a deterministic float in [0, 1) addressed by
 * the explicit sample key and index; calls never consume shared state. The
 * signal policy uses key `red-compliance` and the stop policy uses key
 * `full-stop`, both with sample index 0.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, Three.js, wall clock,
 * timers, network or unseeded randomness; inputs are never mutated. Exports:
 * `OPPORTUNITY_SAMPLING_VERSION`, `OPPORTUNITY_SAMPLING_LIMITS`,
 * `deriveOpportunitySeed()`, `randomUnit()`.
 */

export const OPPORTUNITY_SAMPLING_VERSION = '305-opportunity-sampling-v1';

export const OPPORTUNITY_SAMPLING_LIMITS = Object.freeze({
  maxKeyLength: 8192,
  maxSampleKeyLength: 8192,
  maxSeed: 0xffffffff,
  maxSampleIndex: Number.MAX_SAFE_INTEGER,
});

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function requireSeed(value, path) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${path}: expected a uint32 seed`);
  }
  return value;
}

function requireKey(value, path, maxLength) {
  if (typeof value !== 'string') throw new TypeError(`${path}: expected a string`);
  if (value.length === 0) throw new RangeError(`${path}: must not be empty`);
  if (value.length > maxLength) {
    throw new RangeError(`${path}: exceeds ${maxLength} UTF-16 code units`);
  }
  if (CONTROL_CHARS.test(value)) {
    throw new RangeError(`${path}: control characters are not allowed`);
  }
  return value;
}

function encodeParts(parts) {
  let out = '';
  for (const part of parts) out += `${part.length}:${part}`;
  return out;
}

/** FNV-1a over UTF-16 code units followed by a fixed uint32 avalanche. */
function hash32(domain, seed, keys) {
  const encoded = encodeParts([
    String(OPPORTUNITY_SAMPLING_VERSION),
    domain,
    String(seed),
    ...keys,
  ]);
  let value = 0x811c9dc5;
  for (let index = 0; index < encoded.length; index += 1) {
    const code = encoded.charCodeAt(index);
    value = Math.imul(value ^ (code & 0xff), 0x01000193);
    value = Math.imul(value ^ (code >>> 8), 0x01000193);
  }
  value = Math.imul(value ^ (value >>> 16), 0x85ebca6b);
  value = Math.imul(value ^ (value >>> 13), 0xc2b2ae35);
  return (value ^ (value >>> 16)) >>> 0;
}

/**
 * Derive the deterministic uint32 opportunity seed for one vehicle/opportunity.
 */
export function deriveOpportunitySeed(vehicleSeed, opportunityKey) {
  const seed = requireSeed(vehicleSeed, 'vehicleSeed');
  const key = requireKey(
    opportunityKey,
    'opportunityKey',
    OPPORTUNITY_SAMPLING_LIMITS.maxKeyLength,
  );
  return hash32('opportunity-seed', seed, [key]);
}

/**
 * Deterministic unit sample in [0, 1) addressed by seed, key and index.
 */
export function randomUnit(seed, sampleKey, sampleIndex = 0) {
  const checkedSeed = requireSeed(seed, 'seed');
  const key = requireKey(sampleKey, 'sampleKey', OPPORTUNITY_SAMPLING_LIMITS.maxSampleKeyLength);
  if (typeof sampleIndex !== 'number' || !Number.isSafeInteger(sampleIndex) || sampleIndex < 0) {
    throw new RangeError('sampleIndex: expected a non-negative safe integer');
  }
  const sample = hash32('sample', checkedSeed, [key, String(sampleIndex)]);
  return sample / 4294967296;
}
