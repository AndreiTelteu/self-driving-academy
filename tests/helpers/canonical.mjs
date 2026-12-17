/**
 * Canonical JSON serialization and comparison for deterministic snapshots.
 *
 * Produces a stable string for plain JSON-compatible data: object keys are
 * sorted by code unit, numbers are finite shortest-round-trip JSON (with -0
 * normalized to 0), and undefined object properties are omitted like
 * JSON.stringify. Non-finite numbers, undefined array entries, functions,
 * symbols, bigints, cyclic structures and non-plain objects throw instead of
 * silently collapsing. No locale-sensitive APIs are used.
 */

function compareKeys(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function serialize(value, stack) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`canonicalJSON: non-finite number ${value}`);
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (type !== 'object') {
    throw new TypeError(`canonicalJSON: unsupported value of type ${type}`);
  }
  if (stack.has(value)) throw new TypeError('canonicalJSON: cyclic structure');
  stack.add(value);

  let out;
  if (Array.isArray(value)) {
    const parts = [];
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) throw new TypeError('canonicalJSON: sparse arrays are not supported');
      parts.push(serialize(value[i], stack));
    }
    out = `[${parts.join(',')}]`;
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError('canonicalJSON: only plain objects and arrays are supported');
    }
    const keys = Object.keys(value).sort(compareKeys);
    const parts = [];
    for (const key of keys) {
      const child = value[key];
      if (child === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${serialize(child, stack)}`);
    }
    out = `{${parts.join(',')}}`;
  }

  stack.delete(value);
  return out;
}

/** Serialize plain JSON-compatible data to canonical JSON text. */
export function canonicalJSON(value) {
  return serialize(value, new Set());
}

/** Deep-clone plain JSON-compatible data through its canonical form. */
export function canonicalClone(value) {
  return JSON.parse(canonicalJSON(value));
}

/** True when both values serialize to identical canonical JSON. */
export function canonicalEqual(a, b) {
  return canonicalJSON(a) === canonicalJSON(b);
}
