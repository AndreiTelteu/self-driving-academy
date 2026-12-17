/**
 * Validated event bus and deterministic fixed-120-Hz scheduler.
 *
 * Invariants: pure CPU ES module with no DOM, renderer, audio, wall clock,
 * timer, network or unseeded randomness dependency. Every event is a versioned
 * immutable envelope `{ version, eventId, type, tick, sessionId, worldEpoch,
 * learningEpoch, entities, payload }`; strict validation runs before any log,
 * subscriber or queue effect. The scheduler runs periodic decisions on exact
 * 120 Hz tick arithmetic (no float drift, six deterministic entity phases) and
 * identity-fenced urgent invalidations on the next tick. All logs, registries
 * and queues have finite caps.
 *
 * Contract: `createEventBus(options)` publishes validated events with bounded
 * log/identity/subscriber registries; `createScheduler({ bus, ... })` advances
 * consecutive authoritative ticks with periodic and urgent decisions, a bounded
 * decision cache/log and scope invalidation. `defineEventType(name, definition)`
 * and `validateEvent(raw, options)` expose the pure schema helpers.
 */

export const EVENT_VERSION = 1;
export const TICK_HZ = 120;
export const FIXED_DT = 1 / TICK_HZ;

/** Decision cadence every 12 fixed ticks (10 Hz at 120 Hz). */
export const DECISION_CADENCE_TICKS = 12;
/** Analysis sample cadence every 6 fixed ticks (20 Hz at 120 Hz). */
export const ANALYSIS_CADENCE_TICKS = 6;
/** Inclusive maximum age of a cached decision in fixed ticks. */
export const CONTEXT_CACHE_TICKS = 6;
/** Deterministic entity-ID distribution across periodic decision phases. */
export const ENTITY_PHASE_COUNT = 6;

/** Hard finite bounds; factory options may only lower them. */
export const EVENT_LIMITS = Object.freeze({
  maxEventIdLength: 256,
  maxSessionIdLength: 256,
  maxEntityIdLength: 256,
  maxTaskKeyLength: 256,
  maxCacheKeyLength: 256,
  maxEventTypeLength: 64,
  maxSerializedEventLength: 65536,
  maxEventTypes: 128,
  maxEntitiesPerEvent: 16,
  maxRegisteredEntities: 1024,
  maxSubscribers: 64,
  maxBusLog: 1024,
  maxDedupEntries: 2048,
  maxPayloadDepth: 6,
  maxPayloadFields: 64,
  maxPayloadArrayLength: 256,
  maxPayloadStringLength: 1024,
  maxSchedulerTasks: 256,
  maxUrgentQueue: 64,
  maxSchedulerEntities: 1024,
  maxDecisionLog: 512,
  maxDecisionCacheEntries: 256,
  maxDecisionValueDepth: 6,
  maxDecisionValueFields: 64,
  maxDecisionValueArrayLength: 256,
  maxDecisionValueStringLength: 1024,
});

/** Closed reason codes for validation and scheduler decisions. */
export const EVENT_REASON = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  MALFORMED_EVENT: 'MALFORMED_EVENT',
  INVALID_JSON: 'INVALID_JSON',
  DUPLICATE_FIELD: 'DUPLICATE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_VERSION: 'INVALID_VERSION',
  INVALID_EVENT_ID: 'INVALID_EVENT_ID',
  INVALID_EVENT_TYPE: 'INVALID_EVENT_TYPE',
  UNKNOWN_EVENT_TYPE: 'UNKNOWN_EVENT_TYPE',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  FUTURE_TICK: 'FUTURE_TICK',
  SKIPPED_TICK: 'SKIPPED_TICK',
  FOREIGN_SESSION: 'FOREIGN_SESSION',
  FOREIGN_WORLD_EPOCH: 'FOREIGN_WORLD_EPOCH',
  FOREIGN_LEARNING_EPOCH: 'FOREIGN_LEARNING_EPOCH',
  INVALID_ENTITIES: 'INVALID_ENTITIES',
  INVALID_ENTITY_ID: 'INVALID_ENTITY_ID',
  DUPLICATE_ENTITY: 'DUPLICATE_ENTITY',
  FOREIGN_ENTITY: 'FOREIGN_ENTITY',
  ENTITY_LIMIT: 'ENTITY_LIMIT',
  INVALID_PAYLOAD: 'INVALID_PAYLOAD',
  PAYLOAD_LIMIT_EXCEEDED: 'PAYLOAD_LIMIT_EXCEEDED',
  DUPLICATE_EVENT: 'DUPLICATE_EVENT',
  EVENT_ID_CONFLICT: 'EVENT_ID_CONFLICT',
  STALE_IDENTITY: 'STALE_IDENTITY',
  DUPLICATE_EVENT_TYPE: 'DUPLICATE_EVENT_TYPE',
  EVENT_TYPE_LIMIT: 'EVENT_TYPE_LIMIT',
  SUBSCRIBER_LIMIT: 'SUBSCRIBER_LIMIT',
  DISPOSED: 'DISPOSED',
  FAULTED: 'FAULTED',
  URGENT_QUEUE_FULL: 'URGENT_QUEUE_FULL',
  CALLBACK_FAULT: 'CALLBACK_FAULT',
  INVALID_REQUEST: 'INVALID_REQUEST',
  INVALID_CACHE_KEY: 'INVALID_CACHE_KEY',
  INVALID_CACHE_VALUE: 'INVALID_CACHE_VALUE',
  CACHE_MISS: 'CACHE_MISS',
  NO_TICK: 'NO_TICK',
  SCOPE_TICK_MISMATCH: 'SCOPE_TICK_MISMATCH',
});

const ENVELOPE_KEYS = Object.freeze([
  'version',
  'eventId',
  'type',
  'tick',
  'sessionId',
  'worldEpoch',
  'learningEpoch',
  'entities',
  'payload',
]);
const ENVELOPE_KEY_SET = new Set(ENVELOPE_KEYS);
const TYPE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const FIELD_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const RESERVED_FIELD_NAMES = new Set(['__proto__', 'prototype', 'constructor']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

function deny(reason, extras) {
  const out = { ok: false, reason };
  if (extras) {
    for (const key of Object.keys(extras)) {
      const value = extras[key];
      if (value !== undefined) out[key] = value;
    }
  }
  return Object.freeze(out);
}

function allow(extras) {
  const out = { ok: true };
  if (extras) {
    for (const key of Object.keys(extras)) {
      const value = extras[key];
      if (value !== undefined) out[key] = value;
    }
  }
  return Object.freeze(out);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Inspect a candidate plain object without invoking getters. Returns own keys
 * in property order or a closed refusal for symbols, accessors, non-enumerable
 * fields and non-plain objects.
 */
function inspectObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: EVENT_REASON.NON_PLAIN_OBJECT };
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return { ok: false, reason: EVENT_REASON.MALFORMED_EVENT };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, reason: EVENT_REASON.NON_PLAIN_OBJECT };
  }
  let symbols;
  try {
    symbols = Object.getOwnPropertySymbols(value);
  } catch {
    return { ok: false, reason: EVENT_REASON.MALFORMED_EVENT };
  }
  if (symbols.length > 0) return { ok: false, reason: EVENT_REASON.SYMBOL_FIELD };
  let names;
  try {
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: EVENT_REASON.MALFORMED_EVENT };
  }
  const keys = [];
  for (const name of names) {
    const desc = Object.getOwnPropertyDescriptor(value, name);
    if (!desc) continue;
    if (desc.get || desc.set) return { ok: false, reason: EVENT_REASON.ACCESSOR_FIELD, field: name };
    if (!desc.enumerable) return { ok: false, reason: EVENT_REASON.NON_ENUMERABLE_FIELD, field: name };
    keys.push(name);
  }
  return { ok: true, keys };
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function isValidIdentifier(value, maxLength) {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > maxLength) return false;
  if (CONTROL_CHARS.test(value)) return false;
  return value.trim().length > 0;
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function safeErrorMessage(error) {
  try {
    if (error && typeof error.message === 'string') return error.message.slice(0, 256);
    return String(error).slice(0, 256);
  } catch {
    return 'callback fault';
  }
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return Object.freeze(value);
}

/* -------------------------------------------------------------------------- */
/* Strict JSON parser (rejects duplicate object keys before validation)        */
/* -------------------------------------------------------------------------- */

const JSON_MAX_DEPTH = EVENT_LIMITS.maxPayloadDepth + 3;

function parseJsonText(text) {
  if (typeof text !== 'string') return deny(EVENT_REASON.INVALID_JSON);
  if (text.length > EVENT_LIMITS.maxSerializedEventLength) {
    return deny(EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, { field: 'json' });
  }
  let pos = 0;
  const length = text.length;

  const fail = (reason, field) => {
    const error = { parseError: true, reason, field };
    throw error;
  };

  const skipWhitespace = () => {
    while (pos < length) {
      const code = text.charCodeAt(pos);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) pos += 1;
      else break;
    }
  };

  const parseString = () => {
    if (text[pos] !== '"') fail(EVENT_REASON.INVALID_JSON);
    const start = pos;
    pos += 1;
    while (pos < length) {
      const ch = text[pos];
      if (ch === '"') {
        pos += 1;
        const slice = text.slice(start, pos);
        try {
          const parsed = JSON.parse(slice);
          if (typeof parsed !== 'string') fail(EVENT_REASON.INVALID_JSON);
          return parsed;
        } catch {
          fail(EVENT_REASON.INVALID_JSON);
        }
      }
      if (ch === '\\') {
        pos += 2;
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) fail(EVENT_REASON.INVALID_JSON);
      pos += 1;
    }
    fail(EVENT_REASON.INVALID_JSON);
  };

  const parseNumber = () => {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(pos));
    if (!match) fail(EVENT_REASON.INVALID_JSON);
    pos += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) fail(EVENT_REASON.INVALID_JSON);
    return value;
  };

  const parseObject = (depth, path) => {
    if (depth > JSON_MAX_DEPTH) fail(EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, path);
    const out = {};
    const keys = new Set();
    pos += 1;
    skipWhitespace();
    if (text[pos] === '}') {
      pos += 1;
      return out;
    }
    let count = 0;
    while (pos < length) {
      skipWhitespace();
      if (text[pos] !== '"') fail(EVENT_REASON.INVALID_JSON, path);
      const key = parseString();
      const childPath = path ? `${path}.${key}` : key;
      if (keys.has(key)) fail(EVENT_REASON.DUPLICATE_FIELD, childPath);
      if (CONTROL_CHARS.test(key)) fail(EVENT_REASON.INVALID_JSON, childPath);
      keys.add(key);
      count += 1;
      if (count > 512) fail(EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, childPath);
      skipWhitespace();
      if (text[pos] !== ':') fail(EVENT_REASON.INVALID_JSON, childPath);
      pos += 1;
      skipWhitespace();
      const value = parseValue(depth + 1, childPath);
      setOwn(out, key, value);
      skipWhitespace();
      const sep = text[pos];
      if (sep === ',') {
        pos += 1;
        skipWhitespace();
        if (text[pos] === '}') fail(EVENT_REASON.INVALID_JSON, path);
        continue;
      }
      if (sep === '}') {
        pos += 1;
        return out;
      }
      fail(EVENT_REASON.INVALID_JSON, path);
    }
    fail(EVENT_REASON.INVALID_JSON, path);
  };

  const parseArray = (depth, path) => {
    if (depth > JSON_MAX_DEPTH) fail(EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, path);
    const out = [];
    pos += 1;
    skipWhitespace();
    if (text[pos] === ']') {
      pos += 1;
      return out;
    }
    while (pos < length) {
      skipWhitespace();
      if (out.length >= 1024) fail(EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, path);
      out.push(parseValue(depth + 1, `${path}[${out.length}]`));
      skipWhitespace();
      const sep = text[pos];
      if (sep === ',') {
        pos += 1;
        skipWhitespace();
        if (text[pos] === ']') fail(EVENT_REASON.INVALID_JSON, path);
        continue;
      }
      if (sep === ']') {
        pos += 1;
        return out;
      }
      fail(EVENT_REASON.INVALID_JSON, path);
    }
    fail(EVENT_REASON.INVALID_JSON, path);
  };

  const parseValue = (depth, path) => {
    skipWhitespace();
    if (pos >= length) fail(EVENT_REASON.INVALID_JSON, path);
    const ch = text[pos];
    if (ch === '{') return parseObject(depth, path);
    if (ch === '[') return parseArray(depth, path);
    if (ch === '"') return parseString();
    if (text.startsWith('true', pos)) {
      pos += 4;
      return true;
    }
    if (text.startsWith('false', pos)) {
      pos += 5;
      return false;
    }
    if (text.startsWith('null', pos)) {
      pos += 4;
      return null;
    }
    return parseNumber();
  };

  try {
    const value = parseValue(0, '');
    skipWhitespace();
    if (pos !== length) return deny(EVENT_REASON.INVALID_JSON);
    return Object.freeze({ ok: true, value });
  } catch (error) {
    if (error && error.parseError) {
      return deny(error.reason, error.field ? { field: error.field } : undefined);
    }
    return deny(EVENT_REASON.INVALID_JSON);
  }
}

/**
 * Parse event JSON strictly, rejecting duplicate object keys anywhere in the
 * document before any event validation runs. Returns `{ ok, value }` or a
 * closed refusal with `reason` and optional `field` path.
 */
export function parseEventJSON(text) {
  return parseJsonText(text);
}

/* -------------------------------------------------------------------------- */
/* Event type definitions (closed typed payload schemas)                       */
/* -------------------------------------------------------------------------- */

const COMPILED_DEFINITIONS = new WeakMap();
const DESCRIPTOR_KEYS = new Set([
  'type', 'required', 'nullable',
  'minLength', 'maxLength', 'min', 'max', 'minItems', 'maxItems',
  'values', 'items', 'fields',
]);

function assertPlainConfig(value, label) {
  if (!isPlainObject(value)) throw new TypeError(`${label} must be a plain object`);
  const info = inspectObject(value);
  if (!info.ok) throw new TypeError(`${label} is invalid (${info.reason})`);
  return info.keys;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function compileDescriptor(raw, path, depth) {
  const keys = assertPlainConfig(raw, `payload descriptor ${path}`);
  for (const key of keys) {
    if (!DESCRIPTOR_KEYS.has(key)) {
      throw new TypeError(`payload descriptor ${path} has unknown key "${key}"`);
    }
  }
  if (typeof raw.type !== 'string') throw new TypeError(`payload descriptor ${path} requires a type`);
  const type = raw.type;
  if (!['string', 'number', 'integer', 'boolean', 'entity', 'enum', 'array', 'object'].includes(type)) {
    throw new TypeError(`payload descriptor ${path} has unsupported type "${type}"`);
  }
  const required = raw.required === undefined ? true : raw.required;
  if (typeof required !== 'boolean') throw new TypeError(`payload descriptor ${path} required must be boolean`);
  const nullable = raw.nullable === undefined ? false : raw.nullable;
  if (typeof nullable !== 'boolean') throw new TypeError(`payload descriptor ${path} nullable must be boolean`);

  const allowedByType = {
    string: new Set(['type', 'required', 'nullable', 'minLength', 'maxLength']),
    number: new Set(['type', 'required', 'nullable', 'min', 'max']),
    integer: new Set(['type', 'required', 'nullable', 'min', 'max']),
    boolean: new Set(['type', 'required', 'nullable']),
    entity: new Set(['type', 'required', 'nullable']),
    enum: new Set(['type', 'required', 'nullable', 'values']),
    array: new Set(['type', 'required', 'nullable', 'items', 'minItems', 'maxItems']),
    object: new Set(['type', 'required', 'nullable', 'fields']),
  };
  for (const key of keys) {
    if (!allowedByType[type].has(key)) {
      throw new TypeError(`payload descriptor ${path} key "${key}" is not valid for ${type}`);
    }
  }

  if (type === 'string') {
    const minLength = raw.minLength === undefined ? 0 : raw.minLength;
    const maxLength = raw.maxLength === undefined ? EVENT_LIMITS.maxPayloadStringLength : raw.maxLength;
    if (!Number.isInteger(minLength) || minLength < 0 || minLength > EVENT_LIMITS.maxPayloadStringLength) {
      throw new RangeError(`payload descriptor ${path} minLength is out of range`);
    }
    if (!Number.isInteger(maxLength) || maxLength < minLength || maxLength > EVENT_LIMITS.maxPayloadStringLength) {
      throw new RangeError(`payload descriptor ${path} maxLength is out of range`);
    }
    const out = { type, required, nullable, minLength, maxLength };
    return Object.freeze(out);
  }
  if (type === 'number' || type === 'integer') {
    if (raw.min !== undefined && (typeof raw.min !== 'number' || !Number.isFinite(raw.min))) {
      throw new RangeError(`payload descriptor ${path} min must be a finite number`);
    }
    if (raw.max !== undefined && (typeof raw.max !== 'number' || !Number.isFinite(raw.max))) {
      throw new RangeError(`payload descriptor ${path} max must be a finite number`);
    }
    if (raw.min !== undefined && raw.max !== undefined && raw.min > raw.max) {
      throw new RangeError(`payload descriptor ${path} min must be <= max`);
    }
    const out = { type, required, nullable };
    if (raw.min !== undefined) out.min = raw.min;
    if (raw.max !== undefined) out.max = raw.max;
    return Object.freeze(out);
  }
  if (type === 'boolean' || type === 'entity') {
    return Object.freeze({ type, required, nullable });
  }
  if (type === 'enum') {
    if (!Array.isArray(raw.values) || raw.values.length === 0 || raw.values.length > EVENT_LIMITS.maxPayloadFields) {
      throw new RangeError(`payload descriptor ${path} requires 1..${EVENT_LIMITS.maxPayloadFields} enum values`);
    }
    const seen = new Set();
    const values = [];
    for (const value of raw.values) {
      if (typeof value !== 'string' || value.length > EVENT_LIMITS.maxPayloadStringLength) {
        throw new TypeError(`payload descriptor ${path} enum values must be bounded strings`);
      }
      if (seen.has(value)) throw new RangeError(`payload descriptor ${path} has duplicate enum value`);
      seen.add(value);
      values.push(value);
    }
    return Object.freeze({ type, required, nullable, values: Object.freeze(values) });
  }
  if (type === 'array') {
    if (!hasOwn(raw, 'items')) throw new TypeError(`payload descriptor ${path} requires items`);
    if (depth >= EVENT_LIMITS.maxPayloadDepth) {
      throw new RangeError(`payload descriptor ${path} exceeds maximum nesting depth`);
    }
    const items = compileDescriptor(raw.items, `${path}[]`, depth + 1);
    const minItems = raw.minItems === undefined ? 0 : raw.minItems;
    const maxItems = raw.maxItems === undefined ? EVENT_LIMITS.maxPayloadArrayLength : raw.maxItems;
    if (!Number.isInteger(minItems) || minItems < 0 || minItems > EVENT_LIMITS.maxPayloadArrayLength) {
      throw new RangeError(`payload descriptor ${path} minItems is out of range`);
    }
    if (!Number.isInteger(maxItems) || maxItems < minItems || maxItems > EVENT_LIMITS.maxPayloadArrayLength) {
      throw new RangeError(`payload descriptor ${path} maxItems is out of range`);
    }
    return Object.freeze({ type, required, nullable, items, minItems, maxItems });
  }
  // object
  if (!hasOwn(raw, 'fields')) throw new TypeError(`payload descriptor ${path} requires fields`);
  if (depth >= EVENT_LIMITS.maxPayloadDepth) {
    throw new RangeError(`payload descriptor ${path} exceeds maximum nesting depth`);
  }
  const compiled = compilePayloadFields(raw.fields, path, depth + 1);
  const normalized = {};
  for (const field of compiled.fields) setOwn(normalized, field.name, field.descriptor);
  return Object.freeze({ type, required, nullable, fields: Object.freeze(normalized) });
}

function compilePayloadFields(rawFields, path, depth) {
  const keys = assertPlainConfig(rawFields, `payload fields ${path || '<root>'}`);
  if (keys.length > EVENT_LIMITS.maxPayloadFields) {
    throw new RangeError(`payload fields ${path || '<root>'} exceed ${EVENT_LIMITS.maxPayloadFields} fields`);
  }
  if (depth > EVENT_LIMITS.maxPayloadDepth) {
    throw new RangeError(`payload fields ${path || '<root>'} exceed maximum nesting depth`);
  }
  const fields = [];
  for (const name of keys) {
    if (!FIELD_PATTERN.test(name) || RESERVED_FIELD_NAMES.has(name)) {
      throw new TypeError(`payload field name "${name}" is invalid`);
    }
    const fieldPath = path ? `${path}.${name}` : name;
    const descriptor = compileDescriptor(rawFields[name], fieldPath, depth);
    fields.push(Object.freeze({ name, descriptor }));
  }
  return { fields };
}

function compileCompiledDefinition(name, definition) {
  const keys = assertPlainConfig(definition, `event type ${name}`);
  for (const key of keys) {
    if (key !== 'entities' && key !== 'payload') {
      throw new TypeError(`event type ${name} has unknown definition key "${key}"`);
    }
  }
  let minEntities = 0;
  let maxEntities = EVENT_LIMITS.maxEntitiesPerEvent;
  if (definition.entities !== undefined) {
    const entityKeys = assertPlainConfig(definition.entities, `event type ${name} entities`);
    for (const key of entityKeys) {
      if (key !== 'min' && key !== 'max') {
        throw new TypeError(`event type ${name} entities has unknown key "${key}"`);
      }
    }
    if (definition.entities.min !== undefined) {
      if (!Number.isInteger(definition.entities.min) || definition.entities.min < 0 ||
          definition.entities.min > EVENT_LIMITS.maxEntitiesPerEvent) {
        throw new RangeError(`event type ${name} entities.min is out of range`);
      }
      minEntities = definition.entities.min;
    }
    if (definition.entities.max !== undefined) {
      if (!Number.isInteger(definition.entities.max) || definition.entities.max < 0 ||
          definition.entities.max > EVENT_LIMITS.maxEntitiesPerEvent) {
        throw new RangeError(`event type ${name} entities.max is out of range`);
      }
      maxEntities = definition.entities.max;
    }
    if (minEntities > maxEntities) throw new RangeError(`event type ${name} entities.min must be <= max`);
  }
  if (!hasOwn(definition, 'payload')) throw new TypeError(`event type ${name} requires payload fields`);
  const compiledPayload = compilePayloadFields(definition.payload, '', 0);
  const normalizedPayload = {};
  const fieldMap = new Map();
  for (const field of compiledPayload.fields) {
    setOwn(normalizedPayload, field.name, field.descriptor);
    fieldMap.set(field.name, field.descriptor);
  }
  const normalized = Object.freeze({
    name,
    version: EVENT_VERSION,
    entities: Object.freeze({ min: minEntities, max: maxEntities }),
    payload: Object.freeze(normalizedPayload),
  });
  const compiled = {
    name,
    minEntities,
    maxEntities,
    fields: Object.freeze(compiledPayload.fields),
    fieldMap,
    definition: normalized,
  };
  return { normalized, compiled };
}

/**
 * Define a versioned event type with a closed typed payload schema.
 * Supported descriptor types: string, number, integer, boolean, entity, enum,
 * array and object. Every descriptor is closed; unknown descriptor keys,
 * duplicate enum values and out-of-range bounds throw TypeError/RangeError.
 */
export function defineEventType(name, definition) {
  if (typeof name !== 'string' || !TYPE_PATTERN.test(name)) {
    throw new TypeError('event type name must match /^[A-Z][A-Z0-9_]{0,63}$/');
  }
  if (isPlainObject(definition)) {
    const cached = COMPILED_DEFINITIONS.get(definition);
    if (cached) {
      if (cached.name !== name) {
        throw new TypeError(`event type definition name "${cached.name}" does not match "${name}"`);
      }
      return definition;
    }
  }
  const { normalized, compiled } = compileCompiledDefinition(name, definition);
  COMPILED_DEFINITIONS.set(normalized, compiled);
  return normalized;
}

function resolveCompiledDefinition(name, rawOrNormalized) {
  if (isPlainObject(rawOrNormalized)) {
    const cached = COMPILED_DEFINITIONS.get(rawOrNormalized);
    if (cached) return cached;
  }
  return compileCompiledDefinition(name, rawOrNormalized).compiled;
}

/* -------------------------------------------------------------------------- */
/* Payload validation + cloning                                                */
/* -------------------------------------------------------------------------- */

function validatePayloadObject(input, compiled, path, depth, context) {
  if (depth > EVENT_LIMITS.maxPayloadDepth) {
    return deny(EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, { field: path || 'payload' });
  }
  const info = inspectObject(input);
  if (!info.ok) {
    if (info.reason === EVENT_REASON.NON_PLAIN_OBJECT) {
      return deny(EVENT_REASON.INVALID_PAYLOAD, { field: path || 'payload' });
    }
    return deny(info.reason, { field: path ? `${path}.${info.field || ''}` : info.field });
  }
  for (const key of info.keys) {
    if (!compiled.fieldMap.has(key)) {
      return deny(EVENT_REASON.UNKNOWN_FIELD, { field: path ? `${path}.${key}` : key });
    }
  }
  const present = new Set(info.keys);
  const out = {};
  for (const field of compiled.fields) {
    if (!present.has(field.name)) {
      if (field.descriptor.required) {
        return deny(EVENT_REASON.MISSING_FIELD, { field: path ? `${path}.${field.name}` : field.name });
      }
      continue;
    }
    const fieldPath = path ? `${path}.${field.name}` : field.name;
    const result = validateDescriptor(input[field.name], field.descriptor, fieldPath, depth + 1, context);
    if (!result.ok) return result;
    setOwn(out, field.name, result.value);
  }
  return { ok: true, value: Object.freeze(out) };
}

function validateDescriptor(value, desc, path, depth, context) {
  if (depth > EVENT_LIMITS.maxPayloadDepth + 1) {
    return deny(EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, { field: path });
  }
  if (value === null) {
    if (desc.nullable) return { ok: true, value: null };
    return deny(EVENT_REASON.INVALID_PAYLOAD, { field: path });
  }
  switch (desc.type) {
    case 'boolean':
      if (typeof value !== 'boolean') return deny(EVENT_REASON.INVALID_PAYLOAD, { field: path });
      return { ok: true, value };
    case 'string': {
      if (typeof value !== 'string') return deny(EVENT_REASON.INVALID_PAYLOAD, { field: path });
      if (value.length < desc.minLength || value.length > desc.maxLength) {
        return deny(EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, { field: path });
      }
      return { ok: true, value };
    }
    case 'entity': {
      if (!isValidIdentifier(value, EVENT_LIMITS.maxEntityIdLength)) {
        return deny(EVENT_REASON.INVALID_ENTITY_ID, { field: path });
      }
      if (context.isEntityRegistered && !context.isEntityRegistered(value)) {
        return deny(EVENT_REASON.FOREIGN_ENTITY, { field: path });
      }
      return { ok: true, value };
    }
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return deny(EVENT_REASON.INVALID_PAYLOAD, { field: path });
      }
      if (desc.type === 'integer' && !Number.isSafeInteger(value)) {
        return deny(EVENT_REASON.INVALID_PAYLOAD, { field: path });
      }
      if (desc.min !== undefined && value < desc.min) {
        return deny(EVENT_REASON.INVALID_PAYLOAD, { field: path });
      }
      if (desc.max !== undefined && value > desc.max) {
        return deny(EVENT_REASON.INVALID_PAYLOAD, { field: path });
      }
      return { ok: true, value };
    }
    case 'enum': {
      if (typeof value !== 'string') return deny(EVENT_REASON.INVALID_PAYLOAD, { field: path });
      if (!desc.values.includes(value)) return deny(EVENT_REASON.INVALID_PAYLOAD, { field: path });
      return { ok: true, value };
    }
    case 'array': {
      if (!Array.isArray(value)) return deny(EVENT_REASON.INVALID_PAYLOAD, { field: path });
      if (value.length < desc.minItems || value.length > desc.maxItems) {
        return deny(EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, { field: path });
      }
      const out = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) return deny(EVENT_REASON.INVALID_PAYLOAD, { field: `${path}[${index}]` });
        const result = validateDescriptor(value[index], desc.items, `${path}[${index}]`, depth, context);
        if (!result.ok) return result;
        out.push(result.value);
      }
      return { ok: true, value: Object.freeze(out) };
    }
    case 'object': {
      const nested = { fields: Object.keys(desc.fields).map((name) => ({ name, descriptor: desc.fields[name] })) };
      const fieldMap = new Map(nested.fields.map((field) => [field.name, field.descriptor]));
      return validatePayloadObject(value, {
        fields: nested.fields,
        fieldMap,
      }, path, depth, context);
    }
    default:
      return deny(EVENT_REASON.INVALID_PAYLOAD, { field: path });
  }
}

/** Validate and clone arbitrary bounded plain decision data (scheduler cache). */
function cloneBoundedData(value, path, depth, seen) {
  if (depth > EVENT_LIMITS.maxDecisionValueDepth) {
    return deny(EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, { field: path || 'value' });
  }
  if (value === null) return { ok: true, value: null };
  const type = typeof value;
  if (type === 'boolean') return { ok: true, value };
  if (type === 'number') {
    if (!Number.isFinite(value)) return deny(EVENT_REASON.INVALID_CACHE_VALUE, { field: path || 'value' });
    return { ok: true, value: Object.is(value, -0) ? 0 : value };
  }
  if (type === 'string') {
    if (value.length > EVENT_LIMITS.maxDecisionValueStringLength) {
      return deny(EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, { field: path || 'value' });
    }
    return { ok: true, value };
  }
  if (type !== 'object') {
    return deny(EVENT_REASON.INVALID_CACHE_VALUE, { field: path || 'value' });
  }
  if (seen.has(value)) return deny(EVENT_REASON.INVALID_CACHE_VALUE, { field: path || 'value' });
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    if (value.length > EVENT_LIMITS.maxDecisionValueArrayLength) {
      seen.delete(value);
      return deny(EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, { field: path || 'value' });
    }
    const array = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value) || value[index] === undefined) {
        seen.delete(value);
        return deny(EVENT_REASON.INVALID_CACHE_VALUE, { field: `${path || 'value'}[${index}]` });
      }
      const result = cloneBoundedData(value[index], `${path || 'value'}[${index}]`, depth + 1, seen);
      if (!result.ok) {
        seen.delete(value);
        return result;
      }
      array.push(result.value);
    }
    seen.delete(value);
    return { ok: true, value: Object.freeze(array) };
  }
  const info = inspectObject(value);
  if (!info.ok) {
    seen.delete(value);
    if (info.reason === EVENT_REASON.NON_PLAIN_OBJECT) {
      return deny(EVENT_REASON.INVALID_CACHE_VALUE, { field: path || 'value' });
    }
    return deny(info.reason, { field: path ? `${path}.${info.field || ''}` : info.field });
  }
  if (info.keys.length > EVENT_LIMITS.maxDecisionValueFields) {
    seen.delete(value);
    return deny(EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, { field: path || 'value' });
  }
  const keys = [...info.keys].sort(compareCodeUnits);
  const object = {};
  for (const key of keys) {
    if (key.length > EVENT_LIMITS.maxDecisionValueStringLength) {
      seen.delete(value);
      return deny(EVENT_REASON.PAYLOAD_LIMIT_EXCEEDED, { field: path || 'value' });
    }
    const childPath = path ? `${path}.${key}` : key;
    const result = cloneBoundedData(value[key], childPath, depth + 1, seen);
    if (!result.ok) {
      seen.delete(value);
      return result;
    }
    setOwn(object, key, result.value);
  }
  seen.delete(value);
  return { ok: true, value: Object.freeze(object) };
}

/* -------------------------------------------------------------------------- */
/* Envelope validation                                                         */
/* -------------------------------------------------------------------------- */

function validateEventWithCompiled(raw, compiledTypes, context) {
  try {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return deny(EVENT_REASON.MALFORMED_EVENT);
    }
    const info = inspectObject(raw);
    if (!info.ok) {
      if (info.reason === EVENT_REASON.NON_PLAIN_OBJECT) return deny(EVENT_REASON.MALFORMED_EVENT);
      return deny(info.reason, info.field ? { field: info.field } : undefined);
    }
    const present = new Set(info.keys);
    for (const key of info.keys) {
      if (!ENVELOPE_KEY_SET.has(key)) return deny(EVENT_REASON.UNKNOWN_FIELD, { field: key });
    }
    for (const key of ENVELOPE_KEYS) {
      if (!present.has(key)) return deny(EVENT_REASON.MISSING_FIELD, { field: key });
    }

    if (raw.version !== EVENT_VERSION) {
      return deny(EVENT_REASON.INVALID_VERSION, { field: 'version' });
    }
    if (!isValidIdentifier(raw.eventId, EVENT_LIMITS.maxEventIdLength)) {
      return deny(EVENT_REASON.INVALID_EVENT_ID, { field: 'eventId' });
    }
    if (typeof raw.type !== 'string' || !TYPE_PATTERN.test(raw.type)) {
      return deny(EVENT_REASON.INVALID_EVENT_TYPE, { field: 'type' });
    }
    const compiled = compiledTypes.get(raw.type);
    if (!compiled) {
      return deny(EVENT_REASON.UNKNOWN_EVENT_TYPE, { field: 'type' });
    }
    if (!Number.isSafeInteger(raw.tick) || raw.tick < 0) {
      return deny(EVENT_REASON.INVALID_TICK, { field: 'tick' });
    }
    if (context.tick !== undefined) {
      if (raw.tick < context.tick) return deny(EVENT_REASON.STALE_TICK, { field: 'tick' });
      if (raw.tick > context.tick) return deny(EVENT_REASON.FUTURE_TICK, { field: 'tick' });
    }
    if (!isValidIdentifier(raw.sessionId, EVENT_LIMITS.maxSessionIdLength)) {
      return deny(EVENT_REASON.INVALID_FIELD, { field: 'sessionId' });
    }
    if (context.sessionId !== undefined && raw.sessionId !== context.sessionId) {
      return deny(EVENT_REASON.FOREIGN_SESSION, { field: 'sessionId' });
    }
    if (!Number.isSafeInteger(raw.worldEpoch) || raw.worldEpoch < 0) {
      return deny(EVENT_REASON.INVALID_FIELD, { field: 'worldEpoch' });
    }
    if (context.worldEpoch !== undefined && raw.worldEpoch !== context.worldEpoch) {
      return deny(EVENT_REASON.FOREIGN_WORLD_EPOCH, { field: 'worldEpoch' });
    }
    if (!Number.isSafeInteger(raw.learningEpoch) || raw.learningEpoch < 0) {
      return deny(EVENT_REASON.INVALID_FIELD, { field: 'learningEpoch' });
    }
    if (context.learningEpoch !== undefined && raw.learningEpoch !== context.learningEpoch) {
      return deny(EVENT_REASON.FOREIGN_LEARNING_EPOCH, { field: 'learningEpoch' });
    }

    if (!Array.isArray(raw.entities) || raw.entities.length > EVENT_LIMITS.maxEntitiesPerEvent) {
      return deny(EVENT_REASON.INVALID_ENTITIES, { field: 'entities' });
    }
    const seenEntities = new Set();
    const entities = [];
    for (let index = 0; index < raw.entities.length; index += 1) {
      if (!(index in raw.entities)) return deny(EVENT_REASON.INVALID_ENTITIES, { field: 'entities' });
      const entity = raw.entities[index];
      if (!isValidIdentifier(entity, EVENT_LIMITS.maxEntityIdLength)) {
        return deny(EVENT_REASON.INVALID_ENTITY_ID, { field: `entities[${index}]` });
      }
      if (seenEntities.has(entity)) {
        return deny(EVENT_REASON.DUPLICATE_ENTITY, { field: `entities[${index}]` });
      }
      if (context.isEntityRegistered && !context.isEntityRegistered(entity)) {
        return deny(EVENT_REASON.FOREIGN_ENTITY, { field: `entities[${index}]` });
      }
      seenEntities.add(entity);
      entities.push(entity);
    }
    if (entities.length < compiled.minEntities || entities.length > compiled.maxEntities) {
      return deny(EVENT_REASON.INVALID_ENTITIES, { field: 'entities' });
    }
    entities.sort(compareCodeUnits);

    const payloadResult = validatePayloadObject(raw.payload, compiled, 'payload', 1, context);
    if (!payloadResult.ok) return payloadResult;

    const normalized = {
      version: EVENT_VERSION,
      eventId: raw.eventId,
      type: raw.type,
      tick: raw.tick,
      sessionId: raw.sessionId,
      worldEpoch: raw.worldEpoch,
      learningEpoch: raw.learningEpoch,
      entities: Object.freeze(entities),
      payload: payloadResult.value,
    };
    const event = deepFreeze(normalized);
    return allow({ event });
  } catch {
    return deny(EVENT_REASON.MALFORMED_EVENT);
  }
}

function normalizeValidateOptions(options) {
  if (options === undefined) return {};
  if (!isPlainObject(options)) throw new TypeError('validateEvent options must be a plain object');
  return options;
}

function buildPureContext(options) {
  const compiledTypes = new Map();
  let types = options.eventTypes;
  if (types instanceof Map) {
    for (const [name, definition] of types.entries()) {
      if (typeof name !== 'string' || !TYPE_PATTERN.test(name)) {
        throw new TypeError('eventTypes map keys must be valid event type names');
      }
      compiledTypes.set(name, resolveCompiledDefinition(name, definition));
    }
  } else if (types && typeof types === 'object') {
    for (const name of Object.keys(types)) {
      if (!TYPE_PATTERN.test(name)) throw new TypeError('eventTypes keys must be valid event type names');
      compiledTypes.set(name, resolveCompiledDefinition(name, types[name]));
    }
  } else if (types !== undefined) {
    throw new TypeError('eventTypes must be a Map or plain object');
  }
  let isEntityRegistered = options.isEntityRegistered;
  if (isEntityRegistered !== undefined && typeof isEntityRegistered !== 'function') {
    throw new TypeError('isEntityRegistered must be a function');
  }
  if (isEntityRegistered === undefined && options.entities !== undefined) {
    const set = options.entities instanceof Set ? options.entities : new Set(options.entities);
    isEntityRegistered = (id) => set.has(id);
  }
  if (options.tick !== undefined && (!Number.isSafeInteger(options.tick) || options.tick < 0)) {
    throw new TypeError('tick option must be a non-negative safe integer');
  }
  return {
    compiledTypes,
    context: {
      tick: options.tick,
      sessionId: options.sessionId,
      worldEpoch: options.worldEpoch,
      learningEpoch: options.learningEpoch,
      isEntityRegistered,
    },
  };
}

/**
 * Pure event validation helper. Structural and schema checks always run;
 * context checks (exact authoritative `tick`, session/epoch identity, entity
 * registration) run when the corresponding options are supplied. Never mutates
 * `raw` and returns `{ ok: true, event }` with a deeply frozen normalized copy
 * or a closed refusal `{ ok: false, reason, field? }`.
 */
export function validateEvent(raw, options) {
  let prepared;
  try {
    prepared = buildPureContext(normalizeValidateOptions(options));
  } catch (error) {
    throw error;
  }
  return validateEventWithCompiled(raw, prepared.compiledTypes, prepared.context);
}

/* -------------------------------------------------------------------------- */
/* Event bus                                                                   */
/* -------------------------------------------------------------------------- */

function assertConfigInt(value, fallback, max, label) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RangeError(`${label} must be an integer between 1 and ${max}`);
  }
  return value;
}

function validateScopeOptions(options) {
  const sessionId = options.sessionId;
  if (!isValidIdentifier(sessionId, EVENT_LIMITS.maxSessionIdLength)) {
    throw new TypeError('sessionId must be a bounded non-empty identifier');
  }
  const worldEpoch = options.worldEpoch === undefined ? 0 : options.worldEpoch;
  const learningEpoch = options.learningEpoch === undefined ? 0 : options.learningEpoch;
  const tick = options.tick === undefined ? 0 : options.tick;
  if (!Number.isSafeInteger(worldEpoch) || worldEpoch < 0) {
    throw new RangeError('worldEpoch must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(learningEpoch) || learningEpoch < 0) {
    throw new RangeError('learningEpoch must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(tick) || tick < 0) {
    throw new RangeError('tick must be a non-negative safe integer');
  }
  return { sessionId, worldEpoch, learningEpoch, tick };
}

function assertEntityId(id, label = 'entity id') {
  if (!isValidIdentifier(id, EVENT_LIMITS.maxEntityIdLength)) {
    throw new TypeError(`${label} must be a bounded non-empty identifier`);
  }
  return id;
}

function createRefusalCounters() {
  const counts = {};
  for (const reason of Object.keys(EVENT_REASON)) {
    if (reason !== EVENT_REASON.ACCEPTED) counts[reason] = 0;
  }
  return counts;
}

/**
 * Create a validated event bus. Publishing refuses invalid, stale-tick,
 * foreign-identity/foreign-entity, extra-field and duplicate events before any
 * log, registry or subscriber effect. Logs, dedup identities, entity registry,
 * event types and subscribers are all bounded; oldest log/dedup entries are
 * evicted deterministically and counted.
 */
export function createEventBus(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createEventBus options must be a plain object');
  const identity = validateScopeOptions(options);
  let sessionId = identity.sessionId;
  let worldEpoch = identity.worldEpoch;
  let learningEpoch = identity.learningEpoch;
  let tick = identity.tick;

  const maxLog = assertConfigInt(options.maxLog, EVENT_LIMITS.maxBusLog, EVENT_LIMITS.maxBusLog, 'maxLog');
  const maxDedup = assertConfigInt(options.maxDedup, EVENT_LIMITS.maxDedupEntries, EVENT_LIMITS.maxDedupEntries, 'maxDedup');
  const maxEntityCount = assertConfigInt(options.maxEntities, EVENT_LIMITS.maxRegisteredEntities, EVENT_LIMITS.maxRegisteredEntities, 'maxEntities');
  const maxSubscribers = assertConfigInt(options.maxSubscribers, EVENT_LIMITS.maxSubscribers, EVENT_LIMITS.maxSubscribers, 'maxSubscribers');
  const maxTypes = assertConfigInt(options.maxEventTypes, EVENT_LIMITS.maxEventTypes, EVENT_LIMITS.maxEventTypes, 'maxEventTypes');

  const compiledTypes = new Map();
  const entityRegistry = new Set();
  const log = new Array(maxLog).fill(null);
  let logStart = 0;
  let logCount = 0;
  const dedup = new Map();
  const subscribers = [];
  let nextSubscriberId = 1;

  let disposed = false;
  let acceptedTotal = 0;
  let refusedTotal = 0;
  let deliveredTotal = 0;
  let listenerFaults = 0;
  let evictedLog = 0;
  let duplicateEvents = 0;
  let conflictingEvents = 0;
  let dedupEvictions = 0;
  const refusals = createRefusalCounters();

  function defineTypeInternal(name, definition) {
    if (typeof name !== 'string' || !TYPE_PATTERN.test(name)) {
      throw new TypeError('event type name must match /^[A-Z][A-Z0-9_]{0,63}$/');
    }
    if (compiledTypes.has(name)) throw new RangeError(`event type "${name}" is already defined`);
    if (compiledTypes.size >= maxTypes) throw new RangeError(`event type limit ${maxTypes} exceeded`);
    if (isPlainObject(definition)) {
      const cached = COMPILED_DEFINITIONS.get(definition);
      if (cached) {
        if (cached.name !== name) throw new TypeError(`event type definition name "${cached.name}" does not match "${name}"`);
        compiledTypes.set(name, cached);
        return definition;
      }
    }
    const { normalized, compiled } = compileCompiledDefinition(name, definition);
    COMPILED_DEFINITIONS.set(normalized, compiled);
    compiledTypes.set(name, compiled);
    return normalized;
  }

  if (options.eventTypes !== undefined) {
    if (options.eventTypes instanceof Map) {
      for (const [name, definition] of options.eventTypes.entries()) defineTypeInternal(name, definition);
    } else if (isPlainObject(options.eventTypes)) {
      for (const name of Object.keys(options.eventTypes)) defineTypeInternal(name, options.eventTypes[name]);
    } else {
      throw new TypeError('eventTypes must be a Map or plain object');
    }
  }

  function registerEntityInternal(id) {
    assertEntityId(id);
    if (entityRegistry.has(id)) return allow({ entityId: id, added: false });
    if (entityRegistry.size >= maxEntityCount) {
      return deny(EVENT_REASON.ENTITY_LIMIT, { entityId: id });
    }
    entityRegistry.add(id);
    return allow({ entityId: id, added: true });
  }

  if (options.entities !== undefined) {
    if (!Array.isArray(options.entities) && !(options.entities instanceof Set)) {
      throw new TypeError('entities must be an array or Set');
    }
    for (const id of options.entities) {
      const result = registerEntityInternal(id);
      if (!result.ok) throw new RangeError(`too many registered entities (max ${maxEntityCount})`);
    }
  }

  function recordRefusal(reason) {
    refusedTotal += 1;
    if (hasOwn(refusals, reason)) refusals[reason] += 1;
  }

  function currentContext() {
    return {
      tick,
      sessionId,
      worldEpoch,
      learningEpoch,
      isEntityRegistered: (id) => entityRegistry.has(id),
    };
  }

  function parseInput(raw) {
    if (typeof raw === 'string') return parseJsonText(raw);
    return allow({ value: raw });
  }

  function validateInput(raw) {
    if (disposed) return deny(EVENT_REASON.DISPOSED);
    const parsed = parseInput(raw);
    if (!parsed.ok) return parsed;
    return validateEventWithCompiled(parsed.value, compiledTypes, currentContext());
  }

  function logPush(event) {
    if (logCount < maxLog) {
      log[(logStart + logCount) % maxLog] = event;
      logCount += 1;
      return;
    }
    log[logStart] = event;
    logStart = (logStart + 1) % maxLog;
    evictedLog += 1;
  }

  function logSnapshot(limit) {
    let count = logCount;
    if (limit !== undefined) {
      if (!Number.isInteger(limit) || limit < 0) throw new RangeError('limit must be a non-negative integer');
      count = Math.min(logCount, limit);
    }
    const out = [];
    const start = logCount === 0 ? 0 : (logStart + logCount - count) % maxLog;
    for (let index = 0; index < count; index += 1) out.push(log[(start + index) % maxLog]);
    return Object.freeze(out);
  }

  function dedupRemember(eventId, fingerprint) {
    if (dedup.has(eventId)) dedup.delete(eventId);
    dedup.set(eventId, fingerprint);
    while (dedup.size > maxDedup) {
      const oldest = dedup.keys().next().value;
      dedup.delete(oldest);
      dedupEvictions += 1;
    }
  }

  const bus = {
    get sessionId() { return sessionId; },
    get worldEpoch() { return worldEpoch; },
    get learningEpoch() { return learningEpoch; },
    get tick() { return tick; },
    get disposed() { return disposed; },
    get logCapacity() { return maxLog; },

    defineEventType(name, definition) {
      if (disposed) throw new Error('event bus is disposed');
      return defineTypeInternal(name, definition);
    },

    hasEventType(name) {
      return typeof name === 'string' && compiledTypes.has(name);
    },

    registerEntity(id) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      return registerEntityInternal(id);
    },

    registerEntities(ids) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      if (!Array.isArray(ids)) return deny(EVENT_REASON.INVALID_ENTITIES);
      const added = [];
      for (let index = 0; index < ids.length; index += 1) {
        const id = ids[index];
        if (!isValidIdentifier(id, EVENT_LIMITS.maxEntityIdLength)) {
          return deny(EVENT_REASON.INVALID_ENTITY_ID, { field: `entities[${index}]` });
        }
        if (entityRegistry.has(id)) continue;
        if (entityRegistry.size >= maxEntityCount) {
          return deny(EVENT_REASON.ENTITY_LIMIT, { entityId: id });
        }
        entityRegistry.add(id);
        added.push(id);
      }
      return allow({ added: Object.freeze(added), count: entityRegistry.size });
    },

    removeEntity(id) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      if (!isValidIdentifier(id, EVENT_LIMITS.maxEntityIdLength)) {
        return deny(EVENT_REASON.INVALID_ENTITY_ID);
      }
      const removed = entityRegistry.delete(id);
      return allow({ entityId: id, removed });
    },

    setEntities(ids) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      if (!Array.isArray(ids)) return deny(EVENT_REASON.INVALID_ENTITIES);
      if (ids.length > maxEntityCount) return deny(EVENT_REASON.ENTITY_LIMIT);
      const next = new Set();
      for (let index = 0; index < ids.length; index += 1) {
        const id = ids[index];
        if (!isValidIdentifier(id, EVENT_LIMITS.maxEntityIdLength)) {
          return deny(EVENT_REASON.INVALID_ENTITY_ID, { field: `entities[${index}]` });
        }
        if (next.has(id)) return deny(EVENT_REASON.DUPLICATE_ENTITY, { field: `entities[${index}]` });
        next.add(id);
      }
      entityRegistry.clear();
      for (const id of next) entityRegistry.add(id);
      return allow({ count: entityRegistry.size });
    },

    setTick(nextTick) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      if (!Number.isSafeInteger(nextTick) || nextTick < 0) {
        return deny(EVENT_REASON.INVALID_TICK, { field: 'tick' });
      }
      if (nextTick < tick) return deny(EVENT_REASON.STALE_TICK, { field: 'tick' });
      tick = nextTick;
      return allow({ tick });
    },

    advanceTick() {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      if (tick >= MAX_SAFE_INTEGER) return deny(EVENT_REASON.INVALID_TICK, { field: 'tick' });
      tick += 1;
      return allow({ tick });
    },

    advanceWorldEpoch(nextEpoch, nextEntities) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      const target = nextEpoch === undefined ? worldEpoch + 1 : nextEpoch;
      if (!Number.isSafeInteger(target) || target <= worldEpoch) {
        return deny(EVENT_REASON.FOREIGN_WORLD_EPOCH, { field: 'worldEpoch' });
      }
      if (!Number.isSafeInteger(worldEpoch + 1)) return deny(EVENT_REASON.INVALID_FIELD, { field: 'worldEpoch' });
      let nextSet = new Set();
      if (nextEntities !== undefined) {
        if (!Array.isArray(nextEntities) || nextEntities.length > maxEntityCount) {
          return deny(EVENT_REASON.INVALID_ENTITIES, { field: 'entities' });
        }
        for (let index = 0; index < nextEntities.length; index += 1) {
          const id = nextEntities[index];
          if (!isValidIdentifier(id, EVENT_LIMITS.maxEntityIdLength)) {
            return deny(EVENT_REASON.INVALID_ENTITY_ID, { field: `entities[${index}]` });
          }
          if (nextSet.has(id)) return deny(EVENT_REASON.DUPLICATE_ENTITY, { field: `entities[${index}]` });
          nextSet.add(id);
        }
      }
      worldEpoch = target;
      entityRegistry.clear();
      for (const id of nextSet) entityRegistry.add(id);
      return allow({ worldEpoch });
    },

    advanceLearningEpoch(nextEpoch) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      const target = nextEpoch === undefined ? learningEpoch + 1 : nextEpoch;
      if (!Number.isSafeInteger(target) || target <= learningEpoch) {
        return deny(EVENT_REASON.FOREIGN_LEARNING_EPOCH, { field: 'learningEpoch' });
      }
      if (!Number.isSafeInteger(learningEpoch + 1)) return deny(EVENT_REASON.INVALID_FIELD, { field: 'learningEpoch' });
      learningEpoch = target;
      return allow({ learningEpoch });
    },

    validate(raw) {
      return validateInput(raw);
    },

    publish(raw) {
      if (disposed) {
        recordRefusal(EVENT_REASON.DISPOSED);
        return deny(EVENT_REASON.DISPOSED);
      }
      const parsed = parseInput(raw);
      if (!parsed.ok) {
        recordRefusal(parsed.reason);
        return parsed;
      }
      const result = validateEventWithCompiled(parsed.value, compiledTypes, currentContext());
      if (!result.ok) {
        recordRefusal(result.reason);
        return result;
      }
      const event = result.event;
      const fingerprint = JSON.stringify(event);
      if (dedup.has(event.eventId)) {
        if (dedup.get(event.eventId) === fingerprint) {
          duplicateEvents += 1;
          recordRefusal(EVENT_REASON.DUPLICATE_EVENT);
          return deny(EVENT_REASON.DUPLICATE_EVENT, { eventId: event.eventId });
        }
        conflictingEvents += 1;
        recordRefusal(EVENT_REASON.EVENT_ID_CONFLICT);
        return deny(EVENT_REASON.EVENT_ID_CONFLICT, { eventId: event.eventId });
      }
      // Commit: log + dedup + counters, then synchronous bounded subscriber
      // dispatch. Frozen events isolate subscribers from later mutation.
      dedupRemember(event.eventId, fingerprint);
      logPush(event);
      acceptedTotal += 1;
      const snapshot = subscribers.slice();
      let delivered = 0;
      let faults = 0;
      for (const entry of snapshot) {
        if (entry.types !== null && !entry.types.has(event.type)) continue;
        try {
          entry.handler(event);
          delivered += 1;
        } catch {
          faults += 1;
          listenerFaults += 1;
        }
      }
      deliveredTotal += delivered;
      return allow({ event, delivered, faults });
    },

    subscribe(handler, subscribeOptions) {
      if (disposed) throw new Error('event bus is disposed');
      if (typeof handler !== 'function') throw new TypeError('subscriber handler must be a function');
      if (subscribers.length >= maxSubscribers) {
        throw new RangeError(`subscriber limit ${maxSubscribers} exceeded`);
      }
      let types = null;
      if (subscribeOptions !== undefined) {
        if (!isPlainObject(subscribeOptions)) throw new TypeError('subscribe options must be a plain object');
        const keys = assertPlainConfig(subscribeOptions, 'subscribe options');
        for (const key of keys) {
          if (key !== 'types') throw new TypeError(`subscribe options has unknown key "${key}"`);
        }
        if (subscribeOptions.types !== undefined) {
          const list = Array.isArray(subscribeOptions.types) ? subscribeOptions.types : [subscribeOptions.types];
          if (list.length > 32) throw new RangeError('subscribe type filter is too large');
          const set = new Set();
          for (const type of list) {
            if (typeof type !== 'string' || !TYPE_PATTERN.test(type)) {
              throw new TypeError('subscribe type filters must be valid event type names');
            }
            set.add(type);
          }
          types = set;
        }
      }
      const id = nextSubscriberId;
      nextSubscriberId += 1;
      const entry = { id, handler, types };
      subscribers.push(entry);
      let active = true;
      return function unsubscribe() {
        if (!active) return;
        active = false;
        const index = subscribers.findIndex((candidate) => candidate.id === id);
        if (index !== -1) subscribers.splice(index, 1);
      };
    },

    recentEvents(limit) {
      return logSnapshot(limit);
    },

    stats() {
      const refusalsCopy = {};
      for (const key of Object.keys(refusals)) refusalsCopy[key] = refusals[key];
      return Object.freeze({
        tick,
        sessionId,
        worldEpoch,
        learningEpoch,
        disposed,
        accepted: acceptedTotal,
        refused: refusedTotal,
        delivered: deliveredTotal,
        listenerFaults,
        evictedEvents: evictedLog,
        duplicateEvents,
        conflictingEvents,
        dedupEvictions,
        logSize: logCount,
        logCapacity: maxLog,
        dedupSize: dedup.size,
        dedupCapacity: maxDedup,
        entityCount: entityRegistry.size,
        entityCapacity: maxEntityCount,
        subscriberCount: subscribers.length,
        subscriberCapacity: maxSubscribers,
        typeCount: compiledTypes.size,
        typeCapacity: maxTypes,
        refusals: Object.freeze(refusalsCopy),
      });
    },

    reset() {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      for (let index = 0; index < log.length; index += 1) log[index] = null;
      logStart = 0;
      logCount = 0;
      dedup.clear();
      acceptedTotal = 0;
      refusedTotal = 0;
      deliveredTotal = 0;
      listenerFaults = 0;
      evictedLog = 0;
      duplicateEvents = 0;
      conflictingEvents = 0;
      dedupEvictions = 0;
      for (const key of Object.keys(refusals)) refusals[key] = 0;
      return allow({ tick });
    },

    dispose() {
      if (disposed) return allow({ disposed: true });
      disposed = true;
      for (let index = 0; index < log.length; index += 1) log[index] = null;
      logStart = 0;
      logCount = 0;
      dedup.clear();
      subscribers.length = 0;
      entityRegistry.clear();
      compiledTypes.clear();
      return allow({ disposed: true });
    },
  };

  return Object.freeze(bus);
}

/* -------------------------------------------------------------------------- */
/* Scheduler tick arithmetic                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Deterministic 120 Hz tick phase (0..5) for an entity ID via FNV-1a over UTF-16
 * code units. Stable across runs and platforms; no randomness or locale APIs.
 */
export function entityPhase(entityId) {
  if (typeof entityId !== 'string' || entityId.length === 0) {
    throw new TypeError('entityId must be a non-empty string');
  }
  let hash = 0x811c9dc5;
  for (let index = 0; index < entityId.length; index += 1) {
    hash ^= entityId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % ENTITY_PHASE_COUNT;
}

/** Convert a declared frequency in Hz to an exact integer period at 120 Hz. */
export function ticksForFrequency(frequencyHz) {
  if (typeof frequencyHz !== 'number' || !Number.isFinite(frequencyHz) || frequencyHz <= 0) {
    throw new RangeError('frequencyHz must be a positive finite number');
  }
  const exact = TICK_HZ / frequencyHz;
  const rounded = Math.round(exact);
  if (rounded < 1 || rounded > MAX_SAFE_INTEGER || Math.abs(exact - rounded) > 1e-9) {
    throw new RangeError(`frequencyHz ${frequencyHz} does not map to an exact integer tick period at ${TICK_HZ} Hz`);
  }
  return rounded;
}

/** Convert an integer tick period to a frequency in Hz at 120 Hz. */
export function frequencyForTicks(periodTicks) {
  if (!Number.isSafeInteger(periodTicks) || periodTicks < 1) {
    throw new RangeError('periodTicks must be a positive safe integer');
  }
  return TICK_HZ / periodTicks;
}

/** Phase offset within a period for one of the six deterministic entity phases. */
export function phaseOffsetTicks(periodTicks, phase) {
  if (!Number.isSafeInteger(periodTicks) || periodTicks < 1) {
    throw new RangeError('periodTicks must be a positive safe integer');
  }
  if (!Number.isInteger(phase) || phase < 0 || phase >= ENTITY_PHASE_COUNT) {
    throw new RangeError(`phase must be an integer between 0 and ${ENTITY_PHASE_COUNT - 1}`);
  }
  return Math.floor((phase * periodTicks) / ENTITY_PHASE_COUNT);
}

/** Pure no-drift tick due test anchored on absolute tick arithmetic. */
export function isTickDue(tick, { anchorTick = 0, periodTicks, offsetTicks = 0 }) {
  if (!Number.isSafeInteger(tick) || tick < 0) throw new RangeError('tick must be a non-negative safe integer');
  if (!Number.isSafeInteger(anchorTick) || anchorTick < 0) throw new RangeError('anchorTick must be a non-negative safe integer');
  if (!Number.isSafeInteger(periodTicks) || periodTicks < 1) throw new RangeError('periodTicks must be a positive safe integer');
  if (!Number.isSafeInteger(offsetTicks) || offsetTicks < 0 || offsetTicks >= periodTicks) {
    throw new RangeError('offsetTicks must be within [0, periodTicks)');
  }
  const since = tick - anchorTick;
  if (since < offsetTicks) return false;
  return (since - offsetTicks) % periodTicks === 0;
}

/* -------------------------------------------------------------------------- */
/* Deterministic scheduler                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Create a deterministic scheduler over consecutive authoritative fixed ticks.
 * Periodic tasks run on exact integer tick periods derived from declared Hz
 * (optionally distributed over six entity-ID phases), urgent invalidations run
 * at the next tick before periodic work and coalesce duplicates, and scope
 * changes/reset/dispose clear caches. Callback faults are terminal and do not
 * commit partial batch state.
 */
export function createScheduler(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createScheduler options must be a plain object');
  const bus = options.bus === undefined ? null : options.bus;
  if (bus !== null) {
    if (typeof bus !== 'object' || bus === null ||
        typeof bus.setTick !== 'function' ||
        typeof bus.sessionId !== 'string' ||
        !Number.isSafeInteger(bus.worldEpoch) || !Number.isSafeInteger(bus.learningEpoch)) {
      throw new TypeError('scheduler bus must be an event bus created by createEventBus');
    }
  }
  const startTick = options.startTick === undefined ? 0 : options.startTick;
  if (!Number.isSafeInteger(startTick) || startTick < 0) {
    throw new RangeError('startTick must be a non-negative safe integer');
  }
  const initialScope = bus
    ? { sessionId: bus.sessionId, worldEpoch: bus.worldEpoch, learningEpoch: bus.learningEpoch }
    : {
        sessionId: options.sessionId === undefined ? 'local-session' : options.sessionId,
        worldEpoch: options.worldEpoch === undefined ? 0 : options.worldEpoch,
        learningEpoch: options.learningEpoch === undefined ? 0 : options.learningEpoch,
      };
  if (!isValidIdentifier(initialScope.sessionId, EVENT_LIMITS.maxSessionIdLength)) {
    throw new TypeError('sessionId must be a bounded non-empty identifier');
  }
  if (!Number.isSafeInteger(initialScope.worldEpoch) || initialScope.worldEpoch < 0) {
    throw new RangeError('worldEpoch must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(initialScope.learningEpoch) || initialScope.learningEpoch < 0) {
    throw new RangeError('learningEpoch must be a non-negative safe integer');
  }

  const maxTasks = assertConfigInt(options.maxTasks, EVENT_LIMITS.maxSchedulerTasks, EVENT_LIMITS.maxSchedulerTasks, 'maxTasks');
  const maxUrgent = assertConfigInt(options.maxUrgent, EVENT_LIMITS.maxUrgentQueue, EVENT_LIMITS.maxUrgentQueue, 'maxUrgent');
  const maxEntities = assertConfigInt(options.maxEntities, EVENT_LIMITS.maxSchedulerEntities, EVENT_LIMITS.maxSchedulerEntities, 'maxEntities');
  const maxDecisionLog = assertConfigInt(options.maxDecisionLog, EVENT_LIMITS.maxDecisionLog, EVENT_LIMITS.maxDecisionLog, 'maxDecisionLog');
  const maxCacheEntries = assertConfigInt(options.maxCacheEntries, EVENT_LIMITS.maxDecisionCacheEntries, EVENT_LIMITS.maxDecisionCacheEntries, 'maxCacheEntries');

  let scope = { ...initialScope };
  let lastScope = { ...initialScope };
  let lastTick = null;
  let nextExpected = startTick;
  let inTick = false;
  let activeTick = null;
  let disposed = false;
  let faulted = false;
  let fault = null;
  let contextVersion = 0;

  const tasks = new Map();
  let pendingUrgent = new Map();
  const fences = new Map();
  let nextTicket = 1;
  let nextTaskTicket = 1;
  let decisionLogStart = 0;
  let decisionLogCount = 0;
  const decisionLog = new Array(maxDecisionLog).fill(null);
  const decisionCache = new Map();
  let stagedCacheWrites = null;

  const statsCounters = {
    ticks: 0,
    periodicRuns: 0,
    urgentRuns: 0,
    urgentCoalesced: 0,
    urgentStale: 0,
    urgentOverflow: 0,
    callbackFaults: 0,
    decisionsLogged: 0,
    decisionsEvicted: 0,
    cacheWrites: 0,
    cacheHits: 0,
    cacheMisses: 0,
    cacheEvictions: 0,
    cacheInvalidations: 0,
    cacheExpired: 0,
  };

  function readBusScope() {
    if (bus) {
      return { sessionId: bus.sessionId, worldEpoch: bus.worldEpoch, learningEpoch: bus.learningEpoch };
    }
    return scope;
  }

  function sameScope(a, b) {
    return a.sessionId === b.sessionId &&
      a.worldEpoch === b.worldEpoch &&
      a.learningEpoch === b.learningEpoch;
  }

  function clearCacheEntries(reason) {
    const removed = decisionCache.size;
    decisionCache.clear();
    if (stagedCacheWrites && stagedCacheWrites.size > 0) {
      removed += stagedCacheWrites.size;
      stagedCacheWrites.clear();
    }
    if (removed > 0 && reason !== 'reset') statsCounters.cacheInvalidations += removed;
    return removed;
  }

  function dropPendingUrgentForScope(reason) {
    const count = pendingUrgent.size;
    if (count > 0) pendingUrgent = new Map();
    statsCounters.urgentStale += count;
    return count;
  }

  function applyScopeChange(newScope) {
    clearCacheEntries('scope');
    fences.clear();
    dropPendingUrgentForScope('scope');
    contextVersion += 1;
    scope = { ...newScope };
    lastScope = { ...newScope };
  }

  function syncScope() {
    const current = readBusScope();
    if (!sameScope(current, lastScope)) {
      applyScopeChange(current);
    }
    return scope;
  }

  function currentScope() {
    return { sessionId: scope.sessionId, worldEpoch: scope.worldEpoch, learningEpoch: scope.learningEpoch };
  }

  function validateTaskDefinition(rawTask, checkDuplicate) {
    if (!isPlainObject(rawTask)) throw new TypeError('periodic task must be a plain object');
    const keys = assertPlainConfig(rawTask, 'periodic task');
    const allowed = new Set(['key', 'frequencyHz', 'periodTicks', 'entityId', 'phase', 'anchorTick', 'run']);
    for (const key of keys) {
      if (!allowed.has(key)) throw new TypeError(`periodic task has unknown key "${key}"`);
    }
    if (!isValidIdentifier(rawTask.key, EVENT_LIMITS.maxTaskKeyLength)) {
      throw new TypeError('periodic task key must be a bounded non-empty identifier');
    }
    if (checkDuplicate && tasks.has(rawTask.key)) {
      throw new RangeError(`periodic task "${rawTask.key}" is already registered`);
    }
    const hasFrequency = rawTask.frequencyHz !== undefined;
    const hasPeriod = rawTask.periodTicks !== undefined;
    if (!hasFrequency && !hasPeriod) {
      throw new TypeError('periodic task requires frequencyHz or periodTicks');
    }
    let periodTicks;
    if (hasPeriod) {
      if (!Number.isSafeInteger(rawTask.periodTicks) || rawTask.periodTicks < 1) {
        throw new RangeError('periodTicks must be a positive safe integer');
      }
      periodTicks = rawTask.periodTicks;
    }
    if (hasFrequency) {
      const fromHz = ticksForFrequency(rawTask.frequencyHz);
      if (hasPeriod && fromHz !== periodTicks) {
        throw new RangeError(`periodTicks ${periodTicks} does not match frequencyHz ${rawTask.frequencyHz}`);
      }
      periodTicks = fromHz;
    }
    let entityId = null;
    let phase;
    if (rawTask.entityId !== undefined) {
      if (!isValidIdentifier(rawTask.entityId, EVENT_LIMITS.maxEntityIdLength)) {
        throw new TypeError('periodic task entityId must be a bounded non-empty identifier');
      }
      entityId = rawTask.entityId;
      phase = entityPhase(entityId);
    } else {
      phase = 0;
    }
    if (rawTask.phase !== undefined) {
      if (!Number.isInteger(rawTask.phase) || rawTask.phase < 0 || rawTask.phase >= ENTITY_PHASE_COUNT) {
        throw new RangeError(`periodic task phase must be an integer between 0 and ${ENTITY_PHASE_COUNT - 1}`);
      }
      phase = rawTask.phase;
    }
    const anchorTick = rawTask.anchorTick === undefined ? 0 : rawTask.anchorTick;
    if (!Number.isSafeInteger(anchorTick) || anchorTick < 0) {
      throw new RangeError('periodic task anchorTick must be a non-negative safe integer');
    }
    if (typeof rawTask.run !== 'function') throw new TypeError('periodic task requires a run function');
    const offsetTicks = phaseOffsetTicks(periodTicks, phase);
    return Object.freeze({
      key: rawTask.key,
      entityId,
      phase,
      periodTicks,
      frequencyHz: frequencyTicksValue(periodTicks),
      offsetTicks,
      anchorTick,
      run: rawTask.run,
    });
  }

  function frequencyTicksValue(periodTicks) {
    return TICK_HZ / periodTicks;
  }

  if (options.tasks !== undefined) {
    if (!Array.isArray(options.tasks)) throw new TypeError('tasks must be an array');
    for (const task of options.tasks) addTaskInternal(task);
  }

  function addTaskInternal(rawTask) {
    if (tasks.size >= maxTasks) throw new RangeError(`periodic task limit ${maxTasks} exceeded`);
    const task = validateTaskDefinition(rawTask, true);
    const entry = { ...task, ticket: nextTaskTicket };
    nextTaskTicket += 1;
    tasks.set(entry.key, entry);
    return entry;
  }

  function decisionLogPush(entry) {
    if (decisionLogCount < maxDecisionLog) {
      decisionLog[(decisionLogStart + decisionLogCount) % maxDecisionLog] = entry;
      decisionLogCount += 1;
      return;
    }
    decisionLog[decisionLogStart] = entry;
    decisionLogStart = (decisionLogStart + 1) % maxDecisionLog;
    statsCounters.decisionsEvicted += 1;
  }

  function recentDecisions(limit) {
    let count = decisionLogCount;
    if (limit !== undefined) {
      if (!Number.isInteger(limit) || limit < 0) throw new RangeError('limit must be a non-negative integer');
      count = Math.min(decisionLogCount, limit);
    }
    const out = [];
    const start = decisionLogCount === 0 ? 0 : (decisionLogStart + decisionLogCount - count) % maxDecisionLog;
    for (let index = 0; index < count; index += 1) out.push(decisionLog[(start + index) % maxDecisionLog]);
    return Object.freeze(out);
  }

  function currentTimeTick() {
    if (inTick) return activeTick;
    return lastTick;
  }

  function cacheInvalidateMatching(predicate) {
    let removed = 0;
    for (const [key, entry] of [...decisionCache.entries()]) {
      if (predicate(entry)) {
        decisionCache.delete(key);
        removed += 1;
      }
    }
    if (stagedCacheWrites) {
      for (const [key, entry] of [...stagedCacheWrites.entries()]) {
        if (predicate(entry)) {
          stagedCacheWrites.delete(key);
          removed += 1;
        }
      }
    }
    if (removed > 0) statsCounters.cacheInvalidations += removed;
    return removed;
  }

  function commitCacheWrite(write) {
    if (decisionCache.has(write.key)) decisionCache.delete(write.key);
    decisionCache.set(write.key, write);
    statsCounters.cacheWrites += 1;
    while (decisionCache.size > maxCacheEntries) {
      const oldest = decisionCache.keys().next().value;
      decisionCache.delete(oldest);
      statsCounters.cacheEvictions += 1;
    }
  }

  function buildCacheEntry(key, value, cacheOptions) {
    if (!isValidIdentifier(key, EVENT_LIMITS.maxCacheKeyLength)) {
      return deny(EVENT_REASON.INVALID_CACHE_KEY);
    }
    let entityId = null;
    let incarnation = null;
    let maxAgeTicks = CONTEXT_CACHE_TICKS;
    if (cacheOptions !== undefined) {
      if (!isPlainObject(cacheOptions)) return deny(EVENT_REASON.INVALID_REQUEST);
      const keys = assertPlainConfig(cacheOptions, 'cache options');
      for (const optionKey of keys) {
        if (optionKey !== 'entityId' && optionKey !== 'incarnation' && optionKey !== 'maxAgeTicks') {
          return deny(EVENT_REASON.INVALID_REQUEST, { field: optionKey });
        }
      }
      if (cacheOptions.entityId !== undefined) {
        if (!isValidIdentifier(cacheOptions.entityId, EVENT_LIMITS.maxEntityIdLength)) {
          return deny(EVENT_REASON.INVALID_ENTITY_ID);
        }
        entityId = cacheOptions.entityId;
      }
      if (cacheOptions.incarnation !== undefined) {
        if (!Number.isSafeInteger(cacheOptions.incarnation) || cacheOptions.incarnation < 0) {
          return deny(EVENT_REASON.INVALID_REQUEST, { field: 'incarnation' });
        }
        incarnation = cacheOptions.incarnation;
      }
      if (cacheOptions.maxAgeTicks !== undefined) {
        if (!Number.isInteger(cacheOptions.maxAgeTicks) || cacheOptions.maxAgeTicks < 0 ||
            cacheOptions.maxAgeTicks > CONTEXT_CACHE_TICKS) {
          return deny(EVENT_REASON.INVALID_REQUEST, { field: 'maxAgeTicks' });
        }
        maxAgeTicks = cacheOptions.maxAgeTicks;
      }
    }
    if ((entityId === null) !== (incarnation === null)) {
      return deny(EVENT_REASON.INVALID_REQUEST);
    }
    if (entityId !== null) {
      if (!fences.has(entityId)) return deny(EVENT_REASON.FOREIGN_ENTITY, { entityId });
      if (fences.get(entityId) !== incarnation) {
        return deny(EVENT_REASON.STALE_IDENTITY, { entityId, incarnation });
      }
    }
    const tickNow = currentTimeTick();
    if (tickNow === null) return deny(EVENT_REASON.NO_TICK);
    const cloned = cloneBoundedData(value, '', 0, new WeakSet());
    if (!cloned.ok) return cloned;
    if (cloned.value === undefined) return deny(EVENT_REASON.INVALID_CACHE_VALUE);
    return allow({
      entry: {
        key,
        value: cloned.value,
        tick: tickNow,
        maxAgeTicks,
        scope: currentScope(),
        entityId,
        incarnation,
      },
    });
  }

  function cacheEntryMatchesIdentity(entry, entityId, incarnation) {
    return entry.entityId === entityId && entry.incarnation === incarnation;
  }

  function readCacheEntry(key, cacheOptions) {
    if (disposed) return deny(EVENT_REASON.DISPOSED);
    if (!isValidIdentifier(key, EVENT_LIMITS.maxCacheKeyLength)) {
      return deny(EVENT_REASON.INVALID_CACHE_KEY);
    }
    let entityId = null;
    let incarnation = null;
    let maxAgeTicks = CONTEXT_CACHE_TICKS;
    if (cacheOptions !== undefined) {
      if (!isPlainObject(cacheOptions)) return deny(EVENT_REASON.INVALID_REQUEST);
      const keys = assertPlainConfig(cacheOptions, 'cache options');
      for (const optionKey of keys) {
        if (optionKey !== 'entityId' && optionKey !== 'incarnation' && optionKey !== 'maxAgeTicks') {
          return deny(EVENT_REASON.INVALID_REQUEST, { field: optionKey });
        }
      }
      if (cacheOptions.entityId !== undefined) {
        if (!isValidIdentifier(cacheOptions.entityId, EVENT_LIMITS.maxEntityIdLength)) {
          return deny(EVENT_REASON.INVALID_ENTITY_ID);
        }
        entityId = cacheOptions.entityId;
      }
      if (cacheOptions.incarnation !== undefined) {
        if (!Number.isSafeInteger(cacheOptions.incarnation) || cacheOptions.incarnation < 0) {
          return deny(EVENT_REASON.INVALID_REQUEST, { field: 'incarnation' });
        }
        incarnation = cacheOptions.incarnation;
      }
      if (cacheOptions.maxAgeTicks !== undefined) {
        if (!Number.isInteger(cacheOptions.maxAgeTicks) || cacheOptions.maxAgeTicks < 0 ||
            cacheOptions.maxAgeTicks > CONTEXT_CACHE_TICKS) {
          return deny(EVENT_REASON.INVALID_REQUEST, { field: 'maxAgeTicks' });
        }
        maxAgeTicks = cacheOptions.maxAgeTicks;
      }
    }
    if ((entityId === null) !== (incarnation === null)) return deny(EVENT_REASON.INVALID_REQUEST);
    const tickNow = currentTimeTick();
    if (tickNow === null) {
      statsCounters.cacheMisses += 1;
      return deny(EVENT_REASON.NO_TICK);
    }
    let entry;
    let staged = false;
    if (stagedCacheWrites && stagedCacheWrites.has(key)) {
      entry = stagedCacheWrites.get(key);
      staged = true;
    } else if (decisionCache.has(key)) {
      entry = decisionCache.get(key);
    } else {
      statsCounters.cacheMisses += 1;
      return deny(EVENT_REASON.CACHE_MISS);
    }
    if (!cacheEntryMatchesIdentity(entry, entityId, incarnation)) {
      statsCounters.cacheMisses += 1;
      return deny(EVENT_REASON.STALE_IDENTITY, { entityId, incarnation });
    }
    const current = currentScope();
    if (!sameScope(entry.scope, current)) {
      if (!staged) decisionCache.delete(key);
      statsCounters.cacheMisses += 1;
      return deny(EVENT_REASON.STALE_IDENTITY, { entityId, incarnation });
    }
    if (entry.entityId !== null) {
      if (!fences.has(entry.entityId) || fences.get(entry.entityId) !== entry.incarnation) {
        if (!staged) decisionCache.delete(key);
        statsCounters.cacheMisses += 1;
        return deny(EVENT_REASON.STALE_IDENTITY, { entityId, incarnation });
      }
    }
    const age = tickNow - entry.tick;
    const effectiveMaxAge = Math.min(entry.maxAgeTicks, maxAgeTicks);
    if (age < 0) {
      statsCounters.cacheMisses += 1;
      return deny(EVENT_REASON.FUTURE_TICK);
    }
    if (age > effectiveMaxAge) {
      if (!staged) decisionCache.delete(key);
      statsCounters.cacheExpired += 1;
      statsCounters.cacheMisses += 1;
      return deny(EVENT_REASON.STALE_TICK);
    }
    statsCounters.cacheHits += 1;
    return allow({ value: entry.value, tick: entry.tick, age });
  }

  function resetInternal(resetOptions) {
    const opts = resetOptions === undefined ? {} : resetOptions;
    if (!isPlainObject(opts)) return deny(EVENT_REASON.INVALID_REQUEST);
    const keys = assertPlainConfig(opts, 'reset options');
    for (const key of keys) {
      if (key !== 'tick' && key !== 'clearTasks') {
        return deny(EVENT_REASON.INVALID_REQUEST, { field: key });
      }
    }
    const targetTick = opts.tick === undefined ? nextExpected : opts.tick;
    if (!Number.isSafeInteger(targetTick) || targetTick < 0) {
      return deny(EVENT_REASON.INVALID_TICK);
    }
    const clearTasks = opts.clearTasks === undefined ? false : opts.clearTasks;
    if (typeof clearTasks !== 'boolean') return deny(EVENT_REASON.INVALID_REQUEST);
    pendingUrgent = new Map();
    decisionCache.clear();
    stagedCacheWrites = null;
    fences.clear();
    for (let index = 0; index < decisionLog.length; index += 1) decisionLog[index] = null;
    decisionLogStart = 0;
    decisionLogCount = 0;
    faulted = false;
    fault = null;
    inTick = false;
    activeTick = null;
    lastTick = null;
    nextExpected = targetTick;
    contextVersion = 0;
    nextTicket = 1;
    nextTaskTicket = 1;
    for (const key of Object.keys(statsCounters)) statsCounters[key] = 0;
    if (clearTasks) tasks.clear();
    const current = readBusScope();
    scope = { ...current };
    lastScope = { ...current };
    return allow({ tick: targetTick });
  }

  function recordFault(tick, kind, taskKey, entityId, incarnation, reason, error) {
    const faultEntry = Object.freeze({
      tick,
      kind,
      taskKey,
      entityId,
      incarnation,
      reason,
      message: safeErrorMessage(error),
    });
    fault = faultEntry;
    faulted = true;
    statsCounters.callbackFaults += 1;
    return faultEntry;
  }

  const scheduler = {
    get tick() { return lastTick; },
    get nextTick() { return nextExpected; },
    get sessionId() { return scope.sessionId; },
    get worldEpoch() { return scope.worldEpoch; },
    get learningEpoch() { return scope.learningEpoch; },
    get contextVersion() { return contextVersion; },
    get faulted() { return faulted; },
    get fault() { return fault; },
    get disposed() { return disposed; },

    fenceEntity(entityId, incarnation = 0) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      if (!isValidIdentifier(entityId, EVENT_LIMITS.maxEntityIdLength)) {
        return deny(EVENT_REASON.INVALID_ENTITY_ID);
      }
      if (!Number.isSafeInteger(incarnation) || incarnation < 0) {
        return deny(EVENT_REASON.INVALID_REQUEST, { field: 'incarnation' });
      }
      syncScope();
      const existing = fences.has(entityId);
      if (existing && fences.get(entityId) === incarnation) {
        return allow({ entityId, incarnation, replaced: false });
      }
      if (!existing && fences.size >= maxEntities) {
        return deny(EVENT_REASON.ENTITY_LIMIT, { entityId });
      }
      if (existing) {
        const oldIncarnation = fences.get(entityId);
        let purged = 0;
        for (const [coalesceKey, entry] of [...pendingUrgent.entries()]) {
          if (entry.entityId === entityId && entry.incarnation === oldIncarnation) {
            pendingUrgent.delete(coalesceKey);
            purged += 1;
          }
        }
        statsCounters.urgentStale += purged;
        cacheInvalidateMatching((entry) => entry.entityId === entityId);
      }
      fences.set(entityId, incarnation);
      return allow({ entityId, incarnation, replaced: existing });
    },

    releaseEntity(entityId) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      if (!isValidIdentifier(entityId, EVENT_LIMITS.maxEntityIdLength)) {
        return deny(EVENT_REASON.INVALID_ENTITY_ID);
      }
      syncScope();
      const removed = fences.delete(entityId);
      if (removed) {
        let purged = 0;
        for (const [coalesceKey, entry] of [...pendingUrgent.entries()]) {
          if (entry.entityId === entityId) {
            pendingUrgent.delete(coalesceKey);
            purged += 1;
          }
        }
        statsCounters.urgentStale += purged;
        cacheInvalidateMatching((entry) => entry.entityId === entityId);
      }
      return allow({ entityId, removed });
    },

    getEntityIncarnation(entityId) {
      if (!isValidIdentifier(entityId, EVENT_LIMITS.maxEntityIdLength)) return null;
      return fences.has(entityId) ? fences.get(entityId) : null;
    },

    addPeriodicTask(task) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      try {
        const entry = addTaskInternal(task);
        return allow({
          key: entry.key,
          periodTicks: entry.periodTicks,
          frequencyHz: entry.frequencyHz,
          phase: entry.phase,
          offsetTicks: entry.offsetTicks,
          anchorTick: entry.anchorTick,
        });
      } catch (error) {
        if (error instanceof RangeError) return deny(EVENT_REASON.INVALID_REQUEST, { message: safeErrorMessage(error) });
        return deny(EVENT_REASON.INVALID_REQUEST, { message: safeErrorMessage(error) });
      }
    },

    removePeriodicTask(key) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      if (typeof key !== 'string') return deny(EVENT_REASON.INVALID_REQUEST);
      const removed = tasks.delete(key);
      return allow({ key, removed });
    },

    invalidate(request) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      if (faulted) return deny(EVENT_REASON.FAULTED);
      if (!isPlainObject(request)) return deny(EVENT_REASON.INVALID_REQUEST);
      const keys = assertPlainConfig(request, 'invalidate request');
      const allowed = new Set(['entityId', 'incarnation', 'taskKey', 'reason', 'run']);
      for (const key of keys) {
        if (!allowed.has(key)) return deny(EVENT_REASON.INVALID_REQUEST, { field: key });
      }
      if (!isValidIdentifier(request.entityId, EVENT_LIMITS.maxEntityIdLength)) {
        return deny(EVENT_REASON.INVALID_ENTITY_ID);
      }
      if (!Number.isSafeInteger(request.incarnation) || request.incarnation < 0) {
        return deny(EVENT_REASON.INVALID_REQUEST, { field: 'incarnation' });
      }
      const taskKey = request.taskKey === undefined ? 'context' : request.taskKey;
      if (!isValidIdentifier(taskKey, EVENT_LIMITS.maxTaskKeyLength)) {
        return deny(EVENT_REASON.INVALID_REQUEST, { field: 'taskKey' });
      }
      const reason = request.reason === undefined ? 'CONTEXT_INVALIDATED' : request.reason;
      if (!isValidIdentifier(reason, EVENT_LIMITS.maxTaskKeyLength)) {
        return deny(EVENT_REASON.INVALID_REQUEST, { field: 'reason' });
      }
      if (request.run !== undefined && request.run !== null && typeof request.run !== 'function') {
        return deny(EVENT_REASON.INVALID_REQUEST, { field: 'run' });
      }
      syncScope();
      if (!fences.has(request.entityId)) {
        return deny(EVENT_REASON.FOREIGN_ENTITY, { entityId: request.entityId });
      }
      if (fences.get(request.entityId) !== request.incarnation) {
        return deny(EVENT_REASON.STALE_IDENTITY, {
          entityId: request.entityId,
          incarnation: request.incarnation,
        });
      }
      const run = request.run === null ? null : (request.run === undefined ? null : request.run);
      const coalesceKey = `${taskKey}\u0000${request.entityId}\u0000${request.incarnation}`;
      const existing = pendingUrgent.get(coalesceKey);
      const queuedAfterTick = inTick ? activeTick : lastTick;
      const requestTick = queuedAfterTick === null ? nextExpected : queuedAfterTick;
      const dueTick = inTick ? activeTick + 1 : nextExpected;
      if (existing) {
        existing.coalesced += 1;
        if (existing.run === null && run !== null) existing.run = run;
        statsCounters.urgentCoalesced += 1;
        return allow({
          coalesced: true,
          ticket: existing.ticket,
          requestTick: existing.requestTick,
          dueTick,
        });
      }
      if (pendingUrgent.size >= maxUrgent) {
        statsCounters.urgentOverflow += 1;
        return deny(EVENT_REASON.URGENT_QUEUE_FULL, { entityId: request.entityId });
      }
      const entry = {
        coalesceKey,
        taskKey,
        entityId: request.entityId,
        incarnation: request.incarnation,
        reason,
        run,
        ticket: nextTicket,
        requestTick,
        coalesced: 0,
        ticketOrder: nextTicket,
        scope: currentScope(),
      };
      nextTicket += 1;
      pendingUrgent.set(coalesceKey, entry);
      // Stale cached decisions for this identity must not be served between
      // the invalidation request and the next tick's urgent decision.
      cacheInvalidateMatching((cacheEntry) =>
        cacheEntry.entityId === entry.entityId && cacheEntry.incarnation === entry.incarnation);
      return allow({
        coalesced: false,
        ticket: entry.ticket,
        requestTick: entry.requestTick,
        dueTick,
      });
    },

    setCachedDecision(key, value, cacheOptions) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      if (faulted) return deny(EVENT_REASON.FAULTED);
      syncScope();
      const built = buildCacheEntry(key, value, cacheOptions);
      if (!built.ok) return built;
      const entry = built.entry;
      entry.scope = currentScope();
      if (inTick) {
        if (!stagedCacheWrites) stagedCacheWrites = new Map();
        if (stagedCacheWrites.has(key)) stagedCacheWrites.delete(key);
        stagedCacheWrites.set(key, entry);
      } else {
        commitCacheWrite(entry);
      }
      return allow({ key, tick: entry.tick, value: entry.value });
    },

    readCachedDecision(key, cacheOptions) {
      return readCacheEntry(key, cacheOptions);
    },

    getCachedDecision(key, cacheOptions) {
      const result = readCacheEntry(key, cacheOptions);
      return result.ok ? result.value : null;
    },

    recentDecisions(limit) {
      return recentDecisions(limit);
    },

    advanceWorldEpoch(nextEpoch) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      if (bus) {
        const result = bus.advanceWorldEpoch(nextEpoch);
        if (result.ok) syncScope();
        return result;
      }
      const target = nextEpoch === undefined ? scope.worldEpoch + 1 : nextEpoch;
      if (!Number.isSafeInteger(target) || target <= scope.worldEpoch) {
        return deny(EVENT_REASON.FOREIGN_WORLD_EPOCH, { field: 'worldEpoch' });
      }
      applyScopeChange({ ...scope, worldEpoch: target });
      return allow({ worldEpoch: scope.worldEpoch });
    },

    advanceLearningEpoch(nextEpoch) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      if (bus) {
        const result = bus.advanceLearningEpoch(nextEpoch);
        if (result.ok) syncScope();
        return result;
      }
      const target = nextEpoch === undefined ? scope.learningEpoch + 1 : nextEpoch;
      if (!Number.isSafeInteger(target) || target <= scope.learningEpoch) {
        return deny(EVENT_REASON.FOREIGN_LEARNING_EPOCH, { field: 'learningEpoch' });
      }
      applyScopeChange({ ...scope, learningEpoch: target });
      return allow({ learningEpoch: scope.learningEpoch });
    },

    reset(resetOptions) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      return resetInternal(resetOptions);
    },

    dispose() {
      if (disposed) return allow({ disposed: true });
      disposed = true;
      pendingUrgent = new Map();
      decisionCache.clear();
      stagedCacheWrites = null;
      fences.clear();
      tasks.clear();
      for (let index = 0; index < decisionLog.length; index += 1) decisionLog[index] = null;
      decisionLogStart = 0;
      decisionLogCount = 0;
      return allow({ disposed: true });
    },

    stats() {
      return Object.freeze({
        tick: lastTick,
        nextTick: nextExpected,
        sessionId: scope.sessionId,
        worldEpoch: scope.worldEpoch,
        learningEpoch: scope.learningEpoch,
        contextVersion,
        disposed,
        faulted,
        fault,
        taskCount: tasks.size,
        taskCapacity: maxTasks,
        pendingUrgent: pendingUrgent.size,
        urgentCapacity: maxUrgent,
        fenceCount: fences.size,
        fenceCapacity: maxEntities,
        decisionLogSize: decisionLogCount,
        decisionLogCapacity: maxDecisionLog,
        cacheSize: decisionCache.size + (stagedCacheWrites ? stagedCacheWrites.size : 0),
        cacheCapacity: maxCacheEntries,
        ...statsCounters,
      });
    },

    advance(tick) {
      if (disposed) return deny(EVENT_REASON.DISPOSED);
      if (faulted) return deny(EVENT_REASON.FAULTED, { fault });
      if (!Number.isSafeInteger(tick) || tick < 0) {
        return deny(EVENT_REASON.INVALID_TICK, { field: 'tick' });
      }
      if (tick < nextExpected) {
        return deny(EVENT_REASON.STALE_TICK, { expectedTick: nextExpected });
      }
      if (tick > nextExpected) {
        return deny(EVENT_REASON.SKIPPED_TICK, { expectedTick: nextExpected });
      }
      syncScope();
      if (bus) {
        const tickResult = bus.setTick(tick);
        if (!tickResult.ok) {
          return deny(EVENT_REASON.SCOPE_TICK_MISMATCH, {
            field: 'tick',
            detail: tickResult.reason,
          });
        }
      }

      const dueUrgentMap = pendingUrgent;
      pendingUrgent = new Map();
      const dueUrgent = [...dueUrgentMap.values()].sort((a, b) => {
        if (a.requestTick !== b.requestTick) return a.requestTick - b.requestTick;
        const byEntity = compareCodeUnits(a.entityId, b.entityId);
        if (byEntity !== 0) return byEntity;
        if (a.ticket !== b.ticket) return a.ticket - b.ticket;
        return compareCodeUnits(a.taskKey, b.taskKey);
      });
      const duePeriodic = [];
      for (const task of tasks.values()) {
        if (isTickDue(tick, {
          anchorTick: task.anchorTick,
          periodTicks: task.periodTicks,
          offsetTicks: task.offsetTicks,
        })) {
          duePeriodic.push(task);
        }
      }
      duePeriodic.sort((a, b) => compareCodeUnits(a.key, b.key));

      const staged = {
        entries: [],
        urgentRuns: 0,
        periodicRuns: 0,
        urgentStale: 0,
        contextVersionIncrement: 0,
      };
      stagedCacheWrites = new Map();
      inTick = true;
      activeTick = tick;
      const scopeNow = currentScope();
      const scopeSnapshot = Object.freeze({ ...scopeNow });
      let faultEntry = null;

      try {
        for (const entry of dueUrgent) {
          const live = fences.has(entry.entityId) && fences.get(entry.entityId) === entry.incarnation;
          const sameIdentity = sameScope(entry.scope, scopeNow);
          if (!live || !sameIdentity) {
            staged.urgentStale += 1;
            continue;
          }
          const context = Object.freeze({
            tick,
            kind: 'URGENT',
            taskKey: entry.taskKey,
            entityId: entry.entityId,
            incarnation: entry.incarnation,
            phase: entityPhase(entry.entityId),
            periodTicks: null,
            frequencyHz: null,
            anchorTick: null,
            reason: entry.reason,
            requestTick: entry.requestTick,
            sessionId: scopeSnapshot.sessionId,
            worldEpoch: scopeSnapshot.worldEpoch,
            learningEpoch: scopeSnapshot.learningEpoch,
          });
          if (entry.run !== null) {
            try {
              entry.run(context);
            } catch (error) {
              faultEntry = recordFault(tick, 'URGENT', entry.taskKey, entry.entityId, entry.incarnation, entry.reason, error);
              break;
            }
          }
          staged.entries.push(Object.freeze({
            tick,
            kind: 'URGENT',
            taskKey: entry.taskKey,
            entityId: entry.entityId,
            incarnation: entry.incarnation,
            reason: entry.reason,
          }));
          staged.urgentRuns += 1;
          staged.contextVersionIncrement += 1;
        }

        if (!faultEntry) {
          for (const task of duePeriodic) {
            const incarnation = task.entityId !== null && fences.has(task.entityId)
              ? fences.get(task.entityId)
              : null;
            const context = Object.freeze({
              tick,
              kind: 'PERIODIC',
              taskKey: task.key,
              entityId: task.entityId,
              incarnation,
              phase: task.phase,
              periodTicks: task.periodTicks,
              frequencyHz: task.frequencyHz,
              anchorTick: task.anchorTick,
              reason: null,
              requestTick: null,
              sessionId: scopeSnapshot.sessionId,
              worldEpoch: scopeSnapshot.worldEpoch,
              learningEpoch: scopeSnapshot.learningEpoch,
            });
            try {
              task.run(context);
            } catch (error) {
              faultEntry = recordFault(tick, 'PERIODIC', task.key, task.entityId, incarnation, null, error);
              break;
            }
            staged.entries.push(Object.freeze({
              tick,
              kind: 'PERIODIC',
              taskKey: task.key,
              entityId: task.entityId,
              incarnation,
              reason: null,
            }));
            staged.periodicRuns += 1;
          }
        }
      } finally {
        inTick = false;
        activeTick = null;
      }

      if (faultEntry) {
        stagedCacheWrites = null;
        return deny(EVENT_REASON.CALLBACK_FAULT, { tick, fault: faultEntry });
      }

      // Commit staged batch state atomically: decision log, cache writes,
      // counters and authoritative tick.
      for (const write of stagedCacheWrites.values()) commitCacheWrite(write);
      stagedCacheWrites = null;
      for (const entry of staged.entries) {
        decisionLogPush(entry);
        statsCounters.decisionsLogged += 1;
      }
      statsCounters.ticks += 1;
      statsCounters.periodicRuns += staged.periodicRuns;
      statsCounters.urgentRuns += staged.urgentRuns;
      statsCounters.urgentStale += staged.urgentStale;
      contextVersion += staged.contextVersionIncrement;
      lastTick = tick;
      nextExpected = tick + 1;

      return allow({
        tick,
        urgent: staged.urgentRuns,
        periodic: staged.periodicRuns,
        staleUrgent: staged.urgentStale,
        entries: Object.freeze(staged.entries),
      });
    },
  };

  return Object.freeze(scheduler);
}
