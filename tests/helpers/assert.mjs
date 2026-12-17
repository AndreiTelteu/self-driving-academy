/**
 * Deterministic assertions: float tolerances, canonical snapshots and replay.
 *
 * Built on node:assert/strict with no wall clock, DOM or network access.
 */
import assert from 'node:assert/strict';
import { canonicalJSON } from './canonical.mjs';

function toleranceOf(options) {
  if (typeof options === 'number') {
    if (!Number.isFinite(options) || options < 0) {
      throw new RangeError('tolerance must be a non-negative finite number');
    }
    return { abs: options, rel: 0 };
  }
  if (options === null || typeof options !== 'object') {
    throw new TypeError('tolerance must be a number or { abs, rel }');
  }
  const { abs = 1e-9, rel = 0 } = options;
  if (!Number.isFinite(abs) || abs < 0) {
    throw new RangeError('abs tolerance must be a non-negative finite number');
  }
  if (!Number.isFinite(rel) || rel < 0) {
    throw new RangeError('rel tolerance must be a non-negative finite number');
  }
  return { abs, rel };
}

/**
 * Deterministic float comparison. Accepts either an absolute tolerance number
 * or `{ abs, rel }`; a value passes when `diff <= abs` or
 * `diff <= rel * max(|a|, |b|)`. NaN never matches; identical infinities do.
 */
export function nearlyEqual(actual, expected, options = 1e-9) {
  if (typeof actual !== 'number' || typeof expected !== 'number') {
    throw new TypeError('nearlyEqual expects two numbers');
  }
  const { abs, rel } = toleranceOf(options);
  if (Number.isNaN(actual) || Number.isNaN(expected)) return false;
  if (actual === expected) return true;
  if (!Number.isFinite(actual) || !Number.isFinite(expected)) return false;
  const diff = Math.abs(actual - expected);
  if (diff <= abs) return true;
  return rel > 0 && diff <= rel * Math.max(Math.abs(actual), Math.abs(expected));
}

/** Assert that two numbers are equal within the given tolerance. */
export function assertClose(actual, expected, options = 1e-9, message = '') {
  if (nearlyEqual(actual, expected, options)) return;
  const { abs, rel } = toleranceOf(options);
  const diff = Number.isFinite(actual) && Number.isFinite(expected)
    ? Math.abs(actual - expected)
    : NaN;
  const prefix = message ? `${message}: ` : '';
  assert.fail(`${prefix}expected ${actual} ≈ ${expected} (diff ${diff}, abs ${abs}, rel ${rel})`);
}

/** Assert that two values have byte-identical canonical JSON. */
export function assertCanonicalEqual(actual, expected, message = '') {
  const actualJSON = canonicalJSON(actual);
  const expectedJSON = canonicalJSON(expected);
  if (actualJSON === expectedJSON) return;
  const prefix = message ? `${message}: ` : '';
  assert.fail(`${prefix}canonical mismatch\n  actual:   ${actualJSON}\n  expected: ${expectedJSON}`);
}

/**
 * Run a synchronous scenario twice and assert that both runs produce
 * byte-identical canonical JSON. Returns the first run's result.
 */
export function assertDeterministic(run, message = 'scenario') {
  if (typeof run !== 'function') throw new TypeError('assertDeterministic expects a function');
  const first = run();
  const second = run();
  assertCanonicalEqual(second, first, `${message} must be deterministic`);
  return first;
}
