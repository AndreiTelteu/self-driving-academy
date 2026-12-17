/**
 * Manual style-tuning domain (PBI 298): immutable slider drafts bound to an
 * exact profile base version, atomic MANUAL_TUNING delta validation and
 * version creation through the shared profile store, deterministic
 * cancel/no-difference/stale-base refusals, and two-call learning-epoch
 * invalidation through the shared profile barrier.
 *
 * Invariants: pure deterministic ES module; no DOM, renderer, Three.js, wall
 * clock, timers, network or unseeded randomness. A draft always binds to one
 * `baseVersionId` and checksum and never mutates the base version. Every
 * applied delta carries `MANUAL_TUNING` origin/operation and no fabricated
 * evidence, observations or confidence; changes with evidence are refused by
 * the catalog delta gate, unchanged values never become changes, and invalid
 * values or unknown/extension keys reject the whole delta atomically. No XP is
 * granted, no mission completes and no evidence ledger or learning job is
 * written: the module has no progression, mission, evidence or learning-job
 * port at all, and every result reports zero side-effect counters. Cancel
 * without differences and zero-difference apply create no version. A base
 * changed in the meantime is refused explicitly as `STALE_BASE` unless the same
 * intervention already produced a matching immutable version (idempotent
 * `ALREADY_APPLIED` replay). Applying creates one `MANUAL_TUNING` version and
 * starts the existing profile barrier `RESTORE` path for that version: the
 * first call is `PENDING` for `tick + 1`, and the resolve call commits the
 * epoch rotation exactly once (close the open segment with `PROFILE_CHANGE`,
 * publish the target for the next common tick, cancel old-generation jobs,
 * rotate `learningEpoch` by one and open the next segment at the same tick).
 */

import { TICK_HZ } from './events.js';
import { getParameter, V1_PARAMETER_KEYS } from './parameters.js';
import {
  PROFILES_VERSION,
  PROFILES_SCHEMA_VERSION,
  PROFILES_CATALOG_VERSION,
  PROFILES_UNITS,
  PROFILE_REASONS,
  PROFILE_VALUE_ORIGINS,
  PROFILE_BARRIER_STATUSES,
  ProfileValidationError,
  validateProfileDelta,
  verifyProfileVersionChecksum,
} from './profiles.js';

export const MANUAL_TUNING_VERSION = '298-manual-tuning-v1';
export const MANUAL_TUNING_SCHEMA_VERSION = PROFILES_SCHEMA_VERSION;
export const MANUAL_TUNING_CATALOG_VERSION = PROFILES_CATALOG_VERSION;
export const MANUAL_TUNING_UNITS = PROFILES_UNITS;
export const MANUAL_TUNING_TICK_HZ = TICK_HZ;
export const MANUAL_TUNING_FIXED_DT = 1 / MANUAL_TUNING_TICK_HZ;
export const MANUAL_TUNING_DRAFT_KIND = 'MANUAL_TUNING_DRAFT';
export const MANUAL_TUNING_VALIDATOR = Object.freeze({
  contract: 'manual-tuning-v1',
  version: 1,
});
export const MANUAL_TUNING_LIMITS = Object.freeze({
  maxValues: V1_PARAMETER_KEYS.length,
  idCodeUnits: 256,
  reasonCodeUnits: 512,
});
export const MANUAL_TUNING_DRAFT_STATES = Object.freeze({
  DRAFT: 'DRAFT',
  CANCELLED: 'CANCELLED',
});
export const MANUAL_TUNING_STATUSES = Object.freeze({
  DRAFT: 'DRAFT',
  VALID: 'VALID',
  INVALID: 'INVALID',
  NO_DIFFERENCES: 'NO_DIFFERENCES',
  STALE_BASE: 'STALE_BASE',
  CANCELLED: 'CANCELLED',
  PENDING: 'PENDING',
  APPLIED: 'APPLIED',
  ALREADY_APPLIED: 'ALREADY_APPLIED',
  REJECTED: 'REJECTED',
  FAILED: 'FAILED',
  DISPOSED: 'DISPOSED',
});
export const MANUAL_TUNING_REASONS = Object.freeze({
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_REQUEST: 'INVALID_REQUEST',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_DRAFT: 'INVALID_DRAFT',
  DRAFT_CANCELLED: 'DRAFT_CANCELLED',
  DRAFT_ALREADY_APPLIED: 'DRAFT_ALREADY_APPLIED',
  NO_DIFFERENCES: 'NO_DIFFERENCES',
  CANCEL_WITHOUT_DIFFERENCES: 'CANCEL_WITHOUT_DIFFERENCES',
  STALE_BASE: 'STALE_BASE',
  APPLY_PENDING: 'APPLY_PENDING',
  NO_PENDING_APPLY: 'NO_PENDING_APPLY',
  DISPOSED: 'DISPOSED',
  INVALID_TICK: 'INVALID_TICK',
});

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const HEX16 = /^[0-9a-f]{16}$/;
const V1_KEY_ORDER = new Map(V1_PARAMETER_KEYS.map((key, index) => [key, index]));
const DRAFT_FIELDS = new Set([
  'version',
  'kind',
  'origin',
  'state',
  'draftId',
  'revision',
  'profileId',
  'baseVersionId',
  'baseChecksum',
  'schemaVersion',
  'catalogVersion',
  'engineVersion',
  'units',
  'baseParameters',
  'values',
  'interventionId',
  'reason',
  'requestedVersionId',
  'createdAt',
  'createdTick',
]);
const BIND_FIELDS = new Set([
  'baseVersion',
  'profileId',
  'engineVersion',
  'values',
  'draftId',
  'interventionId',
  'reason',
  'requestedVersionId',
  'createdAt',
  'createdTick',
]);
const APPLY_REQUEST_FIELDS = new Set([
  'tick',
  'requestedVersionId',
  'versionId',
  'profileVersionId',
]);

/* -------------------------------------------------------------------------- */
/* Generic deterministic helpers                                              */
/* -------------------------------------------------------------------------- */

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareKeyOrder(a, b) {
  const left = V1_KEY_ORDER.has(a) ? V1_KEY_ORDER.get(a) : Number.MAX_SAFE_INTEGER;
  const right = V1_KEY_ORDER.has(b) ? V1_KEY_ORDER.get(b) : Number.MAX_SAFE_INTEGER;
  if (left !== right) return left - right;
  return compareCodeUnits(a, b);
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedId(value, maxLength = MANUAL_TUNING_LIMITS.idCodeUnits) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function inspectPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: PROFILE_REASONS.NON_PLAIN_OBJECT };
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return { ok: false, reason: PROFILE_REASONS.NON_PLAIN_OBJECT };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, reason: PROFILE_REASONS.NON_PLAIN_OBJECT };
  }
  let symbols;
  let names;
  try {
    symbols = Object.getOwnPropertySymbols(value);
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: PROFILE_REASONS.NON_PLAIN_OBJECT };
  }
  if (symbols.length > 0) return { ok: false, reason: PROFILE_REASONS.SYMBOL_FIELD };
  const fields = new Map();
  for (const name of names) {
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: PROFILE_REASONS.NON_PLAIN_OBJECT, field: name };
    }
    if (!descriptor) continue;
    if (descriptor.get || descriptor.set) {
      return { ok: false, reason: PROFILE_REASONS.ACCESSOR_FIELD, field: name };
    }
    if (!descriptor.enumerable) {
      return { ok: false, reason: PROFILE_REASONS.NON_ENUMERABLE_FIELD, field: name };
    }
    fields.set(name, descriptor.value);
  }
  return { ok: true, names, fields };
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function fnv1a64Hex(text) {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

function stableScalar(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'number') {
    if (Number.isNaN(value)) return 'number:NaN';
    if (value === Number.POSITIVE_INFINITY) return 'number:Infinity';
    if (value === Number.NEGATIVE_INFINITY) return 'number:-Infinity';
    if (Object.is(value, -0)) return 'number:-0';
    return `number:${String(value)}`;
  }
  if (type === 'string') return `string:${JSON.stringify(value)}`;
  if (type === 'boolean') return `boolean:${String(value)}`;
  if (type === 'undefined') return 'undefined';
  return `${type}:[unsupported]`;
}

function serializeValues(values) {
  if (!values || typeof values !== 'object') return '';
  const keys = Object.keys(values).sort(compareCodeUnits);
  return keys.map((key) => `${JSON.stringify(key)}=${stableScalar(values[key])}`).join('&');
}

function sideEffectFields() {
  return {
    xpGranted: 0,
    xpDelta: 0,
    missionsCompleted: 0,
    learningJobsCreated: 0,
    evidenceWrites: 0,
    observationEntries: 0,
    progressionCalls: 0,
  };
}

function normalizeReasonList(items) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return Object.freeze(out);
}

function rejectedResult(code, options = {}) {
  const status = options.status ?? MANUAL_TUNING_STATUSES.REJECTED;
  const nested = normalizeReasonList(options.nestedReasons ?? []);
  const reasons = normalizeReasonList([code, ...nested]);
  return deepFreeze({
    ok: false,
    accepted: false,
    status,
    code,
    reason: code,
    reasons,
    nestedReasons: nested,
    errors: options.errors ?? Object.freeze([]),
    ...sideEffectFields(),
    ...(options.extras ?? {}),
  });
}

function acceptedResult(status, extras = {}) {
  return deepFreeze({
    ok: true,
    accepted: true,
    status,
    code: null,
    reason: null,
    reasons: Object.freeze([]),
    nestedReasons: Object.freeze([]),
    errors: Object.freeze([]),
    ...sideEffectFields(),
    ...extras,
  });
}

function extractErrorMessages(errors) {
  if (!Array.isArray(errors)) return Object.freeze([]);
  return deepFreeze(errors.map((error) => ({ ...error })));
}

function validateAuditCreatedAt(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw === 'string') {
    if (raw.length === 0 || raw.length > MANUAL_TUNING_LIMITS.reasonCodeUnits || CONTROL_CHARS.test(raw)) {
      return { ok: false, reason: PROFILE_REASONS.INVALID_AUDIT_METADATA };
    }
    return { ok: true, value: raw };
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return { ok: true, value: raw };
  return { ok: false, reason: PROFILE_REASONS.INVALID_AUDIT_METADATA };
}

function validateAuditCreatedTick(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (!isNonNegativeSafeInteger(raw)) return { ok: false, reason: PROFILE_REASONS.INVALID_AUDIT_METADATA };
  return { ok: true, value: raw };
}

/* -------------------------------------------------------------------------- */
/* Catalog/base/draft inspection                                              */
/* -------------------------------------------------------------------------- */

function inspectBaseParameters(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return {
      ok: false,
      parameters: null,
      reasons: Object.freeze([inspected.reason]),
      errors: deepFreeze([{ reason: inspected.reason, field: 'parameters' }]),
    };
  }
  if (inspected.names.length === 0) {
    return {
      ok: false,
      parameters: null,
      reasons: Object.freeze([PROFILE_REASONS.PARAMETERS_EMPTY]),
      errors: deepFreeze([{ reason: PROFILE_REASONS.PARAMETERS_EMPTY, field: 'parameters' }]),
    };
  }
  const reasons = [];
  const reasonSet = new Set();
  const errors = [];
  const addError = (reason, extras = {}) => {
    errors.push({ reason, ...extras });
    reasonSet.add(reason);
    reasons.push(reason);
  };
  const sortedNames = [...inspected.names].sort(compareKeyOrder);
  const cleaned = {};
  for (const key of sortedNames) {
    const definition = getParameter(key);
    if (!definition) {
      addError(PROFILE_REASONS.KEY_UNKNOWN, { key });
      continue;
    }
    if (definition.stage !== 'M') {
      addError(PROFILE_REASONS.KEY_EXTENSION_STAGE, { key });
      continue;
    }
    const value = inspected.fields.get(key);
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      addError(PROFILE_REASONS.VALUE_NOT_FINITE, { key });
      continue;
    }
    if (value < definition.min || value > definition.max) {
      addError(PROFILE_REASONS.VALUE_OUT_OF_RANGE, { key });
      continue;
    }
    setOwn(cleaned, key, value);
  }
  if (errors.length > 0) {
    return {
      ok: false,
      parameters: null,
      reasons: normalizeReasonList(reasons),
      errors: deepFreeze(errors),
    };
  }
  const frozenParameters = deepFreeze(cleaned);
  return {
    ok: true,
    parameters: frozenParameters,
    reasons: Object.freeze([]),
    errors: Object.freeze([]),
  };
}

function inspectValuesObject(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return {
      ok: false,
      values: null,
      reason: inspected.reason,
      field: inspected.field ?? 'values',
    };
  }
  if (inspected.names.length > MANUAL_TUNING_LIMITS.maxValues) {
    return {
      ok: false,
      values: null,
      reason: PROFILE_REASONS.DELTA_LIMIT,
      field: 'values',
    };
  }
  const values = {};
  for (const key of [...inspected.names].sort(compareCodeUnits)) {
    const value = inspected.fields.get(key);
    if (value !== null && typeof value === 'object') {
      return {
        ok: false,
        values: null,
        reason: PROFILE_REASONS.VALUE_NOT_FINITE,
        field: `values.${key}`,
      };
    }
    if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
      return {
        ok: false,
        values: null,
        reason: PROFILE_REASONS.VALUE_NOT_FINITE,
        field: `values.${key}`,
      };
    }
    setOwn(values, key, value);
  }
  return { ok: true, values: deepFreeze(values), reason: null, field: null };
}

function valuesMatchBaseParameters(baseParametersA, baseParametersB) {
  const leftKeys = Object.keys(baseParametersA);
  const rightKeys = Object.keys(baseParametersB);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(baseParametersB, key)) return false;
    if (!Object.is(baseParametersA[key], baseParametersB[key])) return false;
  }
  return true;
}

function inspectDraftRecord(draft) {
  const inspected = inspectPlainRecord(draft);
  if (!inspected.ok) {
    return {
      ok: false,
      code: MANUAL_TUNING_REASONS.INVALID_DRAFT,
      nestedReasons: Object.freeze([inspected.reason]),
      errors: deepFreeze([{ reason: inspected.reason, field: inspected.field ?? 'draft' }]),
      fields: null,
    };
  }
  const fields = inspected.fields;
  const errors = [];
  const reasons = [];
  const addError = (reason, extras = {}) => {
    errors.push({ reason, ...extras });
    reasons.push(reason);
  };
  for (const name of inspected.names) {
    if (!DRAFT_FIELDS.has(name)) {
      addError(PROFILE_REASONS.UNKNOWN_FIELD, { field: name, source: MANUAL_TUNING_REASONS.INVALID_DRAFT });
    }
  }
  if (fields.get('version') !== MANUAL_TUNING_VERSION) addError(PROFILE_REASONS.INVALID_FIELD, { field: 'version' });
  if (fields.get('kind') !== MANUAL_TUNING_DRAFT_KIND) addError(PROFILE_REASONS.INVALID_FIELD, { field: 'kind' });
  if (fields.get('origin') !== PROFILE_VALUE_ORIGINS.MANUAL_TUNING) {
    addError(PROFILE_REASONS.PROVENANCE_INVALID, { field: 'origin' });
  }
  const state = fields.get('state');
  if (state !== MANUAL_TUNING_DRAFT_STATES.DRAFT && state !== MANUAL_TUNING_DRAFT_STATES.CANCELLED) {
    addError(PROFILE_REASONS.INVALID_FIELD, { field: 'state' });
  }
  if (!isBoundedId(fields.get('draftId'))) addError(PROFILE_REASONS.INVALID_IDENTITY, { field: 'draftId' });
  if (!isNonNegativeSafeInteger(fields.get('revision'))) addError(PROFILE_REASONS.INVALID_FIELD, { field: 'revision' });
  if (!isBoundedId(fields.get('profileId'))) addError(PROFILE_REASONS.INVALID_PROFILE_ID, { field: 'profileId' });
  if (!isBoundedId(fields.get('baseVersionId'))) addError(PROFILE_REASONS.INVALID_VERSION_ID, { field: 'baseVersionId' });
  const baseChecksum = fields.get('baseChecksum');
  if (typeof baseChecksum !== 'string' || !HEX16.test(baseChecksum)) {
    addError(PROFILE_REASONS.CHECKSUM_INVALID, { field: 'baseChecksum' });
  }
  if (fields.get('schemaVersion') !== MANUAL_TUNING_SCHEMA_VERSION) {
    addError(PROFILE_REASONS.SCHEMA_VERSION_UNSUPPORTED, { field: 'schemaVersion' });
  }
  if (fields.get('catalogVersion') !== MANUAL_TUNING_CATALOG_VERSION) {
    addError(PROFILE_REASONS.CATALOG_VERSION_UNSUPPORTED, { field: 'catalogVersion' });
  }
  if (fields.get('units') !== MANUAL_TUNING_UNITS) addError(PROFILE_REASONS.UNITS_UNSUPPORTED, { field: 'units' });
  if (!isBoundedId(fields.get('engineVersion'))) addError(PROFILE_REASONS.INVALID_FIELD, { field: 'engineVersion' });
  if (!isBoundedId(fields.get('interventionId'))) addError(PROFILE_REASONS.INVALID_IDENTITY, { field: 'interventionId' });
  if (!isBoundedId(fields.get('reason'), MANUAL_TUNING_LIMITS.reasonCodeUnits)) {
    addError(PROFILE_REASONS.REASON_MISSING, { field: 'reason' });
  }
  const requestedVersionId = fields.get('requestedVersionId');
  if (requestedVersionId !== null && requestedVersionId !== undefined) {
    if (!isBoundedId(requestedVersionId)) {
      addError(PROFILE_REASONS.INVALID_VERSION_ID, { field: 'requestedVersionId' });
    } else if (requestedVersionId === fields.get('baseVersionId')) {
      addError(PROFILE_REASONS.SELF_PARENT, { field: 'requestedVersionId' });
    }
  }
  const createdAtCheck = validateAuditCreatedAt(fields.get('createdAt'));
  if (!createdAtCheck.ok) addError(createdAtCheck.reason, { field: 'createdAt' });
  const createdTickCheck = validateAuditCreatedTick(fields.get('createdTick'));
  if (!createdTickCheck.ok) addError(createdTickCheck.reason, { field: 'createdTick' });

  const baseParametersResult = inspectBaseParameters(fields.get('baseParameters'));
  if (!baseParametersResult.ok) {
    for (const reason of baseParametersResult.reasons) {
      addError(reason, { field: 'baseParameters' });
    }
  }
  const valuesResult = inspectValuesObject(fields.get('values'));
  if (!valuesResult.ok) {
    addError(valuesResult.reason, { field: valuesResult.field });
  }
  if (errors.length > 0) {
    return {
      ok: false,
      code: MANUAL_TUNING_REASONS.INVALID_DRAFT,
      nestedReasons: normalizeReasonList(reasons),
      errors: deepFreeze(errors),
      fields: null,
    };
  }
  return {
    ok: true,
    fields,
    draft: {
      state,
      draftId: fields.get('draftId'),
      revision: fields.get('revision'),
      profileId: fields.get('profileId'),
      baseVersionId: fields.get('baseVersionId'),
      baseChecksum,
      schemaVersion: fields.get('schemaVersion'),
      catalogVersion: fields.get('catalogVersion'),
      engineVersion: fields.get('engineVersion'),
      units: fields.get('units'),
      interventionId: fields.get('interventionId'),
      reason: fields.get('reason'),
      requestedVersionId: requestedVersionId === undefined ? null : requestedVersionId,
      createdAt: createdAtCheck.value,
      createdTick: createdTickCheck.value,
      baseParameters: baseParametersResult.parameters,
      values: valuesResult.values,
    },
  };
}

function collectDifferenceEntries(draft) {
  const values = draft.values;
  const baseParameters = draft.baseParameters;
  const keys = Object.keys(values).sort(compareKeyOrder);
  const entries = [];
  for (const key of keys) {
    const hasBase = Object.prototype.hasOwnProperty.call(baseParameters, key);
    const proposed = values[key];
    if (hasBase && Object.is(baseParameters[key], proposed)) continue;
    const definition = getParameter(key);
    const change = {
      key,
      unit: definition && definition.stage === 'M' ? definition.unit : '',
      newValue: proposed,
    };
    if (hasBase) change.oldValue = baseParameters[key];
    entries.push(change);
  }
  return entries;
}

function previewVersionIdFor(draft) {
  if (draft.requestedVersionId !== null) return draft.requestedVersionId;
  let preview = `manual-preview:${fnv1a64Hex(`${draft.draftId}\u0000${draft.revision}\u0000${draft.baseVersionId}`)}`;
  if (preview === draft.baseVersionId) preview = `${preview}:1`;
  return preview;
}

/* -------------------------------------------------------------------------- */
/* Pure draft operations                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Bind an immutable slider draft to one exact base profile version. The base
 * version must carry a valid checksum, the V1 schema/catalog/SI units and a
 * valid catalog parameter snapshot. Staged `values` are validated by
 * `validateManualTuningDraft` / apply, never by silently clamping, rounding or
 * fabricating evidence. No store, ledger, progression or epoch port is touched.
 */
export function bindManualTuningDraft(input) {
  const inspectedInput = inspectPlainRecord(input);
  if (!inspectedInput.ok) {
    return rejectedResult(PROFILE_REASONS.INVALID_REQUEST, {
      nestedReasons: [inspectedInput.reason],
      errors: [{ reason: inspectedInput.reason, field: inspectedInput.field ?? 'input' }],
    });
  }
  for (const name of inspectedInput.names) {
    if (!BIND_FIELDS.has(name)) {
      return rejectedResult(PROFILE_REASONS.UNKNOWN_FIELD, {
        nestedReasons: [PROFILE_REASONS.UNKNOWN_FIELD],
        errors: [{ reason: PROFILE_REASONS.UNKNOWN_FIELD, field: name }],
      });
    }
  }
  const fields = inspectedInput.fields;
  const baseVersion = fields.get('baseVersion');
  if (baseVersion === null || typeof baseVersion !== 'object' || Array.isArray(baseVersion)) {
    return rejectedResult(PROFILE_REASONS.INVALID_VERSION_ID, {
      nestedReasons: [PROFILE_REASONS.INVALID_VERSION_ID],
    });
  }
  const checksum = verifyProfileVersionChecksum(baseVersion);
  if (!checksum.ok) {
    const code = checksum.reason ?? PROFILE_REASONS.CHECKSUM_MISMATCH;
    return rejectedResult(code, {
      nestedReasons: [PROFILE_REASONS.CHECKSUM_MISMATCH],
      errors: [{ reason: code, field: 'baseVersion.checksum' }],
    });
  }
  if (!isBoundedId(baseVersion.versionId)) {
    return rejectedResult(PROFILE_REASONS.INVALID_VERSION_ID);
  }
  if (!isBoundedId(baseVersion.profileId)) {
    return rejectedResult(PROFILE_REASONS.INVALID_PROFILE_ID);
  }
  if (fields.has('profileId') && fields.get('profileId') !== undefined && fields.get('profileId') !== null) {
    if (!isBoundedId(fields.get('profileId'))) {
      return rejectedResult(PROFILE_REASONS.INVALID_PROFILE_ID);
    }
    if (fields.get('profileId') !== baseVersion.profileId) {
      return rejectedResult(PROFILE_REASONS.PROFILE_MISMATCH);
    }
  }
  if (!isBoundedId(baseVersion.engineVersion)) {
    return rejectedResult(PROFILE_REASONS.ENGINE_MISMATCH);
  }
  if (fields.has('engineVersion') && fields.get('engineVersion') !== undefined && fields.get('engineVersion') !== null) {
    if (!isBoundedId(fields.get('engineVersion'))) {
      return rejectedResult(PROFILE_REASONS.ENGINE_MISMATCH);
    }
    if (fields.get('engineVersion') !== baseVersion.engineVersion) {
      return rejectedResult(PROFILE_REASONS.ENGINE_MISMATCH);
    }
  }
  if (baseVersion.schemaVersion !== MANUAL_TUNING_SCHEMA_VERSION) {
    return rejectedResult(PROFILE_REASONS.SCHEMA_VERSION_UNSUPPORTED);
  }
  if (baseVersion.catalogVersion !== MANUAL_TUNING_CATALOG_VERSION) {
    return rejectedResult(PROFILE_REASONS.CATALOG_VERSION_UNSUPPORTED);
  }
  if (baseVersion.units !== MANUAL_TUNING_UNITS) {
    return rejectedResult(PROFILE_REASONS.UNITS_UNSUPPORTED);
  }
  const baseParametersResult = inspectBaseParameters(baseVersion.parameters);
  if (!baseParametersResult.ok) {
    return rejectedResult(PROFILE_REASONS.INVALID_DELTA, {
      nestedReasons: baseParametersResult.reasons,
      errors: baseParametersResult.errors,
    });
  }

  const valuesInput = fields.has('values') ? fields.get('values') : {};
  const valuesResult = inspectValuesObject(valuesInput === undefined ? {} : valuesInput);
  if (!valuesResult.ok) {
    return rejectedResult(valuesResult.reason, {
      nestedReasons: [valuesResult.reason],
      errors: [{ reason: valuesResult.reason, field: valuesResult.field }],
    });
  }

  let draftId = fields.has('draftId') && fields.get('draftId') !== undefined && fields.get('draftId') !== null
    ? fields.get('draftId')
    : null;
  if (draftId === null) {
    draftId = `manual-draft:${fnv1a64Hex(`${baseVersion.profileId}\u0000${baseVersion.versionId}\u0000${baseVersion.checksum}\u0000${serializeValues(valuesResult.values)}`)}`;
  } else if (!isBoundedId(draftId)) {
    return rejectedResult(PROFILE_REASONS.INVALID_IDENTITY, { extras: { field: 'draftId' } });
  }
  let interventionId = fields.has('interventionId')
    && fields.get('interventionId') !== undefined
    && fields.get('interventionId') !== null
    ? fields.get('interventionId')
    : null;
  if (interventionId === null) {
    interventionId = `manual-tuning:${fnv1a64Hex(`${baseVersion.profileId}\u0000${draftId}`)}`;
  } else if (!isBoundedId(interventionId)) {
    return rejectedResult(PROFILE_REASONS.INVALID_IDENTITY, { extras: { field: 'interventionId' } });
  }
  let reason = fields.has('reason') && fields.get('reason') !== undefined && fields.get('reason') !== null
    ? fields.get('reason')
    : 'MANUAL_TUNING';
  if (!isBoundedId(reason, MANUAL_TUNING_LIMITS.reasonCodeUnits)) {
    return rejectedResult(PROFILE_REASONS.REASON_MISSING, { extras: { field: 'reason' } });
  }
  let requestedVersionId = fields.has('requestedVersionId')
    && fields.get('requestedVersionId') !== undefined
    && fields.get('requestedVersionId') !== null
    ? fields.get('requestedVersionId')
    : null;
  if (requestedVersionId !== null) {
    if (!isBoundedId(requestedVersionId)) {
      return rejectedResult(PROFILE_REASONS.INVALID_VERSION_ID, { extras: { field: 'requestedVersionId' } });
    }
    if (requestedVersionId === baseVersion.versionId) {
      return rejectedResult(PROFILE_REASONS.SELF_PARENT, { extras: { field: 'requestedVersionId' } });
    }
  }
  const createdAtCheck = validateAuditCreatedAt(fields.get('createdAt'));
  if (!createdAtCheck.ok) {
    return rejectedResult(createdAtCheck.reason, { extras: { field: 'createdAt' } });
  }
  const createdTickCheck = validateAuditCreatedTick(fields.get('createdTick'));
  if (!createdTickCheck.ok) {
    return rejectedResult(createdTickCheck.reason, { extras: { field: 'createdTick' } });
  }

  const draft = deepFreeze({
    version: MANUAL_TUNING_VERSION,
    kind: MANUAL_TUNING_DRAFT_KIND,
    origin: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
    state: MANUAL_TUNING_DRAFT_STATES.DRAFT,
    draftId,
    revision: 0,
    profileId: baseVersion.profileId,
    baseVersionId: baseVersion.versionId,
    baseChecksum: baseVersion.checksum,
    schemaVersion: MANUAL_TUNING_SCHEMA_VERSION,
    catalogVersion: MANUAL_TUNING_CATALOG_VERSION,
    engineVersion: baseVersion.engineVersion,
    units: MANUAL_TUNING_UNITS,
    baseParameters: baseParametersResult.parameters,
    values: valuesResult.values,
    interventionId,
    reason,
    requestedVersionId,
    createdAt: createdAtCheck.value,
    createdTick: createdTickCheck.value,
  });
  const differences = collectDifferenceEntries(draft).length;
  return acceptedResult(MANUAL_TUNING_STATUSES.DRAFT, {
    valid: true,
    draft,
    draftId,
    profileId: draft.profileId,
    baseVersionId: draft.baseVersionId,
    baseChecksum: draft.baseChecksum,
    interventionId: draft.interventionId,
    requestedVersionId: draft.requestedVersionId,
    revision: 0,
    changeCount: differences,
    hasDifferences: differences > 0,
    storeEffect: 'NONE',
    versionCreated: false,
    epochInvalidated: false,
  });
}

function mergeDraftValues(draft, additions) {
  const merged = {};
  const keys = new Set([...Object.keys(draft.values), ...Object.keys(additions)]);
  for (const key of [...keys].sort(compareCodeUnits)) {
    const value = Object.prototype.hasOwnProperty.call(additions, key) ? additions[key] : draft.values[key];
    setOwn(merged, key, value);
  }
  return deepFreeze(merged);
}

/**
 * Return a new immutable draft revision with additional/updated staged values.
 * Values are staged exactly; catalog validation happens atomically in
 * `validateManualTuningDraft` / apply. Canceled drafts refuse updates.
 */
export function updateManualTuningDraft(draft, valuesInput) {
  const inspectedDraft = inspectDraftRecord(draft);
  if (!inspectedDraft.ok) {
    return rejectedResult(inspectedDraft.code, {
      status: MANUAL_TUNING_STATUSES.INVALID,
      nestedReasons: inspectedDraft.nestedReasons,
      errors: inspectedDraft.errors,
    });
  }
  if (inspectedDraft.draft.state === MANUAL_TUNING_DRAFT_STATES.CANCELLED) {
    return rejectedResult(MANUAL_TUNING_REASONS.DRAFT_CANCELLED, {
      extras: { draftId: inspectedDraft.draft.draftId },
    });
  }
  const valuesResult = inspectValuesObject(valuesInput);
  if (!valuesResult.ok) {
    return rejectedResult(valuesResult.reason, {
      nestedReasons: [valuesResult.reason],
      errors: [{ reason: valuesResult.reason, field: valuesResult.field }],
    });
  }
  const mergedValues = mergeDraftValues(inspectedDraft.draft, valuesResult.values);
  if (Object.keys(mergedValues).length > MANUAL_TUNING_LIMITS.maxValues) {
    return rejectedResult(PROFILE_REASONS.DELTA_LIMIT, {
      extras: { field: 'values' },
    });
  }
  const nextFields = {};
  for (const name of DRAFT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(draft, name)) nextFields[name] = draft[name];
  }
  nextFields.values = mergedValues;
  nextFields.revision = inspectedDraft.draft.revision + 1;
  nextFields.state = MANUAL_TUNING_DRAFT_STATES.DRAFT;
  const nextDraft = deepFreeze(nextFields);
  const differences = collectDifferenceEntries(nextDraft).length;
  return acceptedResult(MANUAL_TUNING_STATUSES.DRAFT, {
    valid: true,
    duplicate: false,
    draft: nextDraft,
    draftId: nextDraft.draftId,
    profileId: nextDraft.profileId,
    baseVersionId: nextDraft.baseVersionId,
    interventionId: nextDraft.interventionId,
    revision: nextDraft.revision,
    changeCount: differences,
    hasDifferences: differences > 0,
    storeEffect: 'NONE',
    versionCreated: false,
    epochInvalidated: false,
  });
}

/** Stage one slider value on a new immutable draft revision. */
export function setManualTuningValue(draft, key, value) {
  if (!isBoundedId(key, MANUAL_TUNING_LIMITS.idCodeUnits)) {
    return rejectedResult(PROFILE_REASONS.INVALID_KEY, {
      extras: { field: 'key' },
    });
  }
  const additions = {};
  setOwn(additions, key, value);
  return updateManualTuningDraft(draft, additions);
}

/** Remove one staged value (reset that slider to the bound base value). */
export function resetManualTuningValue(draft, key) {
  const inspectedDraft = inspectDraftRecord(draft);
  if (!inspectedDraft.ok) {
    return rejectedResult(inspectedDraft.code, {
      status: MANUAL_TUNING_STATUSES.INVALID,
      nestedReasons: inspectedDraft.nestedReasons,
      errors: inspectedDraft.errors,
    });
  }
  if (inspectedDraft.draft.state === MANUAL_TUNING_DRAFT_STATES.CANCELLED) {
    return rejectedResult(MANUAL_TUNING_REASONS.DRAFT_CANCELLED, {
      extras: { draftId: inspectedDraft.draft.draftId },
    });
  }
  if (!isBoundedId(key, MANUAL_TUNING_LIMITS.idCodeUnits)) {
    return rejectedResult(PROFILE_REASONS.INVALID_KEY, { extras: { field: 'key' } });
  }
  if (!Object.prototype.hasOwnProperty.call(inspectedDraft.draft.values, key)) {
    const differences = collectDifferenceEntries(inspectedDraft.draft).length;
    return acceptedResult(MANUAL_TUNING_STATUSES.DRAFT, {
      valid: true,
      duplicate: true,
      draft,
      draftId: draft.draftId,
      profileId: draft.profileId,
      baseVersionId: draft.baseVersionId,
      interventionId: draft.interventionId,
      revision: draft.revision,
      changeCount: differences,
      hasDifferences: differences > 0,
      storeEffect: 'NONE',
      versionCreated: false,
      epochInvalidated: false,
    });
  }
  const merged = {};
  for (const existingKey of Object.keys(inspectedDraft.draft.values).sort(compareCodeUnits)) {
    if (existingKey === key) continue;
    setOwn(merged, existingKey, inspectedDraft.draft.values[existingKey]);
  }
  const nextFields = {};
  for (const name of DRAFT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(draft, name)) nextFields[name] = draft[name];
  }
  nextFields.values = deepFreeze(merged);
  nextFields.revision = inspectedDraft.draft.revision + 1;
  nextFields.state = MANUAL_TUNING_DRAFT_STATES.DRAFT;
  const nextDraft = deepFreeze(nextFields);
  const differences = collectDifferenceEntries(nextDraft).length;
  return acceptedResult(MANUAL_TUNING_STATUSES.DRAFT, {
    valid: true,
    duplicate: false,
    draft: nextDraft,
    draftId: nextDraft.draftId,
    profileId: nextDraft.profileId,
    baseVersionId: nextDraft.baseVersionId,
    interventionId: nextDraft.interventionId,
    revision: nextDraft.revision,
    changeCount: differences,
    hasDifferences: differences > 0,
    storeEffect: 'NONE',
    versionCreated: false,
    epochInvalidated: false,
  });
}

/** Pure slider-value validation against the catalog (no draft/store writes). */
export function validateManualTuningValue(key, value) {
  const definition = typeof key === 'string' ? getParameter(key) : null;
  if (!definition) {
    return rejectedResult(PROFILE_REASONS.KEY_UNKNOWN, { extras: { key: typeof key === 'string' ? key : null } });
  }
  if (definition.stage !== 'M') {
    return rejectedResult(PROFILE_REASONS.KEY_EXTENSION_STAGE, { extras: { key } });
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return rejectedResult(PROFILE_REASONS.VALUE_NOT_FINITE, { extras: { key } });
  }
  if (value < definition.min || value > definition.max) {
    return rejectedResult(PROFILE_REASONS.VALUE_OUT_OF_RANGE, {
      extras: { key, min: definition.min, max: definition.max, value },
    });
  }
  return acceptedResult(MANUAL_TUNING_STATUSES.VALID, {
    valid: true,
    key,
    value,
    unit: definition.unit,
    min: definition.min,
    max: definition.max,
  });
}

function invalidDraftResult(inspected, extras = {}) {
  return rejectedResult(inspected.code, {
    status: extras.status ?? MANUAL_TUNING_STATUSES.INVALID,
    nestedReasons: inspected.nestedReasons,
    errors: inspected.errors,
    extras: {
      valid: false,
      delta: null,
      changes: Object.freeze([]),
      changeCount: 0,
      storeEffect: 'NONE',
      versionCreated: false,
      epochInvalidated: false,
      ...extras.extraFields,
    },
  });
}

/**
 * Pure atomic validation of a draft bound to its base snapshot: builds the
 * canonical `MANUAL_TUNING` delta (no observations/evidence, no fabricated
 * values), rejects zero differences, checks an optional current-base binding
 * and stored base snapshot match, then runs the shared catalog delta gate.
 */
export function validateManualTuningDraft(draft, options = {}) {
  const inspectedOptions = inspectPlainRecord(options);
  if (!inspectedOptions.ok) {
    return rejectedResult(PROFILE_REASONS.INVALID_OPTIONS, {
      status: MANUAL_TUNING_STATUSES.INVALID,
      nestedReasons: [inspectedOptions.reason],
    });
  }
  for (const name of inspectedOptions.names) {
    if (name !== 'currentBaseVersionId' && name !== 'baseVersion') {
      return rejectedResult(PROFILE_REASONS.UNKNOWN_FIELD, {
        status: MANUAL_TUNING_STATUSES.INVALID,
        nestedReasons: [PROFILE_REASONS.UNKNOWN_FIELD],
        extras: { field: name },
      });
    }
  }
  const inspectedDraft = inspectDraftRecord(draft);
  if (!inspectedDraft.ok) return invalidDraftResult(inspectedDraft);
  const bound = inspectedDraft.draft;
  if (bound.state !== MANUAL_TUNING_DRAFT_STATES.DRAFT) {
    return rejectedResult(MANUAL_TUNING_REASONS.DRAFT_CANCELLED, {
      nestedReasons: [MANUAL_TUNING_REASONS.DRAFT_CANCELLED],
      extras: {
        valid: false,
        delta: null,
        changes: Object.freeze([]),
        changeCount: 0,
        draftId: bound.draftId,
        profileId: bound.profileId,
        baseVersionId: bound.baseVersionId,
        storeEffect: 'NONE',
        versionCreated: false,
        epochInvalidated: false,
      },
    });
  }

  const rawCurrent = inspectedOptions.fields.get('currentBaseVersionId');
  if (rawCurrent !== undefined && rawCurrent !== null) {
    if (!isBoundedId(rawCurrent)) {
      return rejectedResult(PROFILE_REASONS.INVALID_VERSION_ID, {
        status: MANUAL_TUNING_STATUSES.INVALID,
        extras: { field: 'currentBaseVersionId' },
      });
    }
    if (rawCurrent !== bound.baseVersionId) {
      return rejectedResult(MANUAL_TUNING_REASONS.STALE_BASE, {
        status: MANUAL_TUNING_STATUSES.STALE_BASE,
        nestedReasons: [PROFILE_REASONS.BASE_VERSION_MISMATCH],
        errors: [{ reason: MANUAL_TUNING_REASONS.STALE_BASE, field: 'baseVersionId' }],
        extras: {
          valid: false,
          stale: true,
          draftId: bound.draftId,
          profileId: bound.profileId,
          baseVersionId: bound.baseVersionId,
          currentBaseVersionId: rawCurrent,
          interventionId: bound.interventionId,
          delta: null,
          changes: Object.freeze([]),
          changeCount: 0,
          storeEffect: 'NONE',
          versionCreated: false,
          epochInvalidated: false,
        },
      });
    }
  }
  const rawBaseVersion = inspectedOptions.fields.get('baseVersion');
  if (rawBaseVersion !== undefined && rawBaseVersion !== null) {
    if (rawBaseVersion === null || typeof rawBaseVersion !== 'object' || Array.isArray(rawBaseVersion)) {
      return rejectedResult(PROFILE_REASONS.INVALID_VERSION_ID, {
        status: MANUAL_TUNING_STATUSES.INVALID,
        extras: { valid: false, delta: null, changes: Object.freeze([]), changeCount: 0 },
      });
    }
    const baseChecksum = verifyProfileVersionChecksum(rawBaseVersion);
    if (!baseChecksum.ok) {
      const code = baseChecksum.reason ?? PROFILE_REASONS.CHECKSUM_MISMATCH;
      return rejectedResult(code, {
        status: MANUAL_TUNING_STATUSES.INVALID,
        nestedReasons: [PROFILE_REASONS.CHECKSUM_MISMATCH],
        extras: {
          valid: false,
          draftId: bound.draftId,
          profileId: bound.profileId,
          baseVersionId: bound.baseVersionId,
          delta: null,
          changes: Object.freeze([]),
          changeCount: 0,
          storeEffect: 'NONE',
          versionCreated: false,
          epochInvalidated: false,
        },
      });
    }
    if (rawBaseVersion.versionId !== bound.baseVersionId
      || rawBaseVersion.profileId !== bound.profileId
      || rawBaseVersion.engineVersion !== bound.engineVersion
      || rawBaseVersion.schemaVersion !== bound.schemaVersion
      || rawBaseVersion.catalogVersion !== bound.catalogVersion
      || rawBaseVersion.units !== bound.units
      || rawBaseVersion.checksum !== bound.baseChecksum
      || !valuesMatchBaseParameters(rawBaseVersion.parameters, bound.baseParameters)) {
      return rejectedResult(MANUAL_TUNING_REASONS.STALE_BASE, {
        status: MANUAL_TUNING_STATUSES.STALE_BASE,
        nestedReasons: [PROFILE_REASONS.BASE_VERSION_MISMATCH],
        errors: [{ reason: MANUAL_TUNING_REASONS.STALE_BASE, field: 'baseVersion' }],
        extras: {
          valid: false,
          stale: true,
          draftId: bound.draftId,
          profileId: bound.profileId,
          baseVersionId: bound.baseVersionId,
          delta: null,
          changes: Object.freeze([]),
          changeCount: 0,
          storeEffect: 'NONE',
          versionCreated: false,
          epochInvalidated: false,
        },
      });
    }
  }

  const rawChanges = collectDifferenceEntries(bound);
  if (rawChanges.length === 0) {
    return rejectedResult(MANUAL_TUNING_REASONS.NO_DIFFERENCES, {
      status: MANUAL_TUNING_STATUSES.NO_DIFFERENCES,
      nestedReasons: [PROFILE_REASONS.DELTA_EMPTY],
      errors: [{ reason: MANUAL_TUNING_REASONS.NO_DIFFERENCES, field: 'values' }],
      extras: {
        valid: false,
        draftId: bound.draftId,
        profileId: bound.profileId,
        baseVersionId: bound.baseVersionId,
        interventionId: bound.interventionId,
        delta: null,
        changes: Object.freeze([]),
        changeCount: 0,
        storeEffect: 'NONE',
        versionCreated: false,
        epochInvalidated: false,
      },
    });
  }

  const deltaInput = {
    baseVersionId: bound.baseVersionId,
    profileId: bound.profileId,
    schemaVersion: bound.schemaVersion,
    catalogVersion: bound.catalogVersion,
    engineVersion: bound.engineVersion,
    units: bound.units,
    validator: MANUAL_TUNING_VALIDATOR,
    interventionId: bound.interventionId,
    reason: bound.reason,
    origin: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
    operation: 'MANUAL_TUNING',
    changes: rawChanges,
  };
  const parent = {
    versionId: bound.baseVersionId,
    profileId: bound.profileId,
    schemaVersion: bound.schemaVersion,
    catalogVersion: bound.catalogVersion,
    engineVersion: bound.engineVersion,
    units: bound.units,
    parameters: bound.baseParameters,
  };
  const context = {
    engineVersion: bound.engineVersion,
    expectedEngineVersion: bound.engineVersion,
    schemaVersion: bound.schemaVersion,
    expectedSchemaVersion: bound.schemaVersion,
    catalogVersion: bound.catalogVersion,
    expectedCatalogVersion: bound.catalogVersion,
    units: bound.units,
    parent,
    expectedBaseVersionId: bound.baseVersionId,
    baseVersionId: bound.baseVersionId,
    profileId: bound.profileId,
    expectedProfileId: bound.profileId,
    profileVersionId: previewVersionIdFor(bound),
  };
  const validated = validateProfileDelta(deltaInput, context);
  if (!validated.ok) {
    const nested = normalizeReasonList((validated.nestedReasons ?? []).filter((item) => item !== validated.code));
    return rejectedResult(validated.code ?? PROFILE_REASONS.INVALID_DELTA, {
      status: MANUAL_TUNING_STATUSES.INVALID,
      nestedReasons: nested.length > 0 ? nested : normalizeReasonList(validated.reasons ?? []),
      errors: extractErrorMessages(validated.errors),
      extras: {
        valid: false,
        draftId: bound.draftId,
        profileId: bound.profileId,
        baseVersionId: bound.baseVersionId,
        interventionId: bound.interventionId,
        delta: null,
        changes: Object.freeze([]),
        changeCount: 0,
        storeEffect: 'NONE',
        versionCreated: false,
        epochInvalidated: false,
      },
    });
  }
  const normalizedDelta = validated.delta;
  return acceptedResult(MANUAL_TUNING_STATUSES.VALID, {
    valid: true,
    draftId: bound.draftId,
    profileId: bound.profileId,
    baseVersionId: bound.baseVersionId,
    interventionId: bound.interventionId,
    requestedVersionId: bound.requestedVersionId,
    delta: normalizedDelta,
    changes: normalizedDelta.changes,
    changeCount: normalizedDelta.changes.length,
    origin: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
    operation: 'MANUAL_TUNING',
    provenance: 'MANUAL_TUNING',
    storeEffect: 'NONE',
    versionCreated: false,
    epochInvalidated: false,
  });
}

/** Alias emphasizing pure delta construction/validation from a draft. */
export function buildManualTuningDelta(draft, options = {}) {
  return validateManualTuningDraft(draft, options);
}

/**
 * Cancel a draft: creates no profile version and touches no store/epoch. A
 * draft without differences refuses cancellation explicitly; a draft with
 * differences returns a frozen CANCELLED copy and zero side effects.
 */
export function cancelManualTuningDraft(draft) {
  const inspectedDraft = inspectDraftRecord(draft);
  if (!inspectedDraft.ok) return invalidDraftResult(inspectedDraft, { status: MANUAL_TUNING_STATUSES.REJECTED });
  const bound = inspectedDraft.draft;
  if (bound.state !== MANUAL_TUNING_DRAFT_STATES.DRAFT) {
    return rejectedResult(MANUAL_TUNING_REASONS.DRAFT_CANCELLED, {
      nestedReasons: [MANUAL_TUNING_REASONS.DRAFT_CANCELLED],
      extras: {
        cancelled: false,
        draftId: bound.draftId,
        profileId: bound.profileId,
        baseVersionId: bound.baseVersionId,
        versionCreated: false,
        storeEffect: 'NONE',
        epochInvalidated: false,
      },
    });
  }
  const differences = collectDifferenceEntries(bound).length;
  if (differences === 0) {
    return rejectedResult(MANUAL_TUNING_REASONS.CANCEL_WITHOUT_DIFFERENCES, {
      nestedReasons: [MANUAL_TUNING_REASONS.NO_DIFFERENCES],
      extras: {
        cancelled: false,
        duplicate: false,
        draft: bound,
        draftId: bound.draftId,
        profileId: bound.profileId,
        baseVersionId: bound.baseVersionId,
        interventionId: bound.interventionId,
        changeCount: 0,
        versionCreated: false,
        created: false,
        versionId: null,
        version: null,
        storeEffect: 'NONE',
        epochInvalidated: false,
      },
    });
  }
  const cancelledDraft = deepFreeze({
    ...draft,
    state: MANUAL_TUNING_DRAFT_STATES.CANCELLED,
  });
  return acceptedResult(MANUAL_TUNING_STATUSES.CANCELLED, {
    cancelled: true,
    duplicate: false,
    draft: cancelledDraft,
    draftId: bound.draftId,
    profileId: bound.profileId,
    baseVersionId: bound.baseVersionId,
    interventionId: bound.interventionId,
    changeCount: differences,
    versionCreated: false,
    created: false,
    versionId: null,
    version: null,
    storeEffect: 'NONE',
    epochInvalidated: false,
  });
}

/* -------------------------------------------------------------------------- */
/* Controller: store + barrier epoch invalidation                            */
/* -------------------------------------------------------------------------- */

function validateControllerOptions(options) {
  const inspected = inspectPlainRecord(options);
  if (!inspected.ok) {
    throw new ProfileValidationError(
      'createManualTuningController options must be a plain object',
      MANUAL_TUNING_REASONS.INVALID_OPTIONS,
    );
  }
  const allowed = new Set(['store', 'barrier', 'engineVersion', 'getCurrentBaseVersionId']);
  for (const name of inspected.names) {
    if (!allowed.has(name)) {
      throw new ProfileValidationError(
        `unknown manual tuning controller option "${name}"`,
        MANUAL_TUNING_REASONS.INVALID_OPTIONS,
      );
    }
  }
  const store = inspected.fields.get('store');
  if (!store || typeof store !== 'object'
    || typeof store.getVersion !== 'function'
    || typeof store.derive !== 'function'
    || typeof store.getInterventionVersion !== 'function') {
    throw new ProfileValidationError(
      'store port must expose getVersion, derive and getInterventionVersion',
      MANUAL_TUNING_REASONS.INVALID_OPTIONS,
    );
  }
  const barrier = inspected.fields.get('barrier');
  if (!barrier || typeof barrier !== 'object'
    || typeof barrier.restore !== 'function'
    || typeof barrier.getState !== 'function') {
    throw new ProfileValidationError(
      'barrier port must expose restore and getState',
      MANUAL_TUNING_REASONS.INVALID_OPTIONS,
    );
  }
  const engineVersion = inspected.fields.get('engineVersion')
    ?? store.engineVersion
    ?? barrier.engineVersion
    ?? null;
  if (!isBoundedId(engineVersion)) {
    throw new ProfileValidationError('engineVersion is required', MANUAL_TUNING_REASONS.INVALID_OPTIONS);
  }
  if (store.engineVersion && store.engineVersion !== engineVersion) {
    throw new ProfileValidationError('engineVersion does not match the store', MANUAL_TUNING_REASONS.INVALID_OPTIONS);
  }
  if (barrier.engineVersion && barrier.engineVersion !== engineVersion) {
    throw new ProfileValidationError('engineVersion does not match the barrier', MANUAL_TUNING_REASONS.INVALID_OPTIONS);
  }
  let getCurrentBaseVersionId = inspected.fields.get('getCurrentBaseVersionId') ?? null;
  if (getCurrentBaseVersionId !== null && typeof getCurrentBaseVersionId !== 'function') {
    throw new ProfileValidationError(
      'getCurrentBaseVersionId must be a function or null',
      MANUAL_TUNING_REASONS.INVALID_OPTIONS,
    );
  }
  return { store, barrier, engineVersion, getCurrentBaseVersionId };
}

function draftFingerprint(draft) {
  try {
    return `fp:${fnv1a64Hex([
      draft.profileId,
      draft.baseVersionId,
      draft.baseChecksum,
      draft.engineVersion,
      draft.interventionId,
      draft.reason,
      draft.requestedVersionId ?? '',
      serializeValues(draft.values),
    ].join('\u0000'))}`;
  } catch {
    return null;
  }
}

function existingVersionMatchesDraft(existing, draft, validation) {
  if (!existing || typeof existing !== 'object') return false;
  if (existing.profileId !== draft.profileId) return false;
  if (existing.parentVersionId !== draft.baseVersionId) return false;
  if (existing.engineVersion !== draft.engineVersion) return false;
  if (existing.provenance?.origin !== PROFILE_VALUE_ORIGINS.MANUAL_TUNING) return false;
  if (existing.provenance?.operation !== 'MANUAL_TUNING') return false;
  if (!existing.delta || existing.delta.baseVersionId !== draft.baseVersionId) return false;
  if (existing.delta.origin !== PROFILE_VALUE_ORIGINS.MANUAL_TUNING) return false;
  const existingChanges = existing.delta.changes;
  if (!Array.isArray(existingChanges) || existingChanges.length !== validation.changes.length) return false;
  const map = new Map();
  for (const change of existingChanges) {
    if (!change || typeof change !== 'object') return false;
    if (change.evidence !== null && change.evidence !== undefined) return false;
    if (map.has(change.key)) return false;
    map.set(change.key, change.newValue);
  }
  if (map.size !== validation.changes.length) return false;
  for (const change of validation.changes) {
    if (!map.has(change.key)) return false;
    if (!Object.is(map.get(change.key), change.newValue)) return false;
  }
  return true;
}

function normalizeApplyRequest(request) {
  if (typeof request === 'number') {
    if (!isNonNegativeSafeInteger(request)) {
      return { ok: false, code: MANUAL_TUNING_REASONS.INVALID_TICK };
    }
    return { ok: true, tick: request, requestedVersionId: null };
  }
  const inspected = inspectPlainRecord(request);
  if (!inspected.ok) {
    return { ok: false, code: MANUAL_TUNING_REASONS.INVALID_REQUEST, nested: [inspected.reason] };
  }
  for (const name of inspected.names) {
    if (!APPLY_REQUEST_FIELDS.has(name)) {
      return { ok: false, code: PROFILE_REASONS.UNKNOWN_FIELD, nested: [PROFILE_REASONS.UNKNOWN_FIELD], field: name };
    }
  }
  const tick = inspected.fields.get('tick');
  if (!isNonNegativeSafeInteger(tick)) {
    return { ok: false, code: MANUAL_TUNING_REASONS.INVALID_TICK };
  }
  let requestedVersionId = null;
  const candidateNames = ['requestedVersionId', 'versionId', 'profileVersionId'];
  for (const name of candidateNames) {
    if (!inspected.fields.has(name)) continue;
    const value = inspected.fields.get(name);
    if (value === undefined || value === null) continue;
    if (!isBoundedId(value)) {
      return { ok: false, code: PROFILE_REASONS.INVALID_VERSION_ID, field: name };
    }
    if (requestedVersionId !== null && requestedVersionId !== value) {
      return { ok: false, code: MANUAL_TUNING_REASONS.INVALID_REQUEST, field: name };
    }
    requestedVersionId = value;
  }
  return { ok: true, tick, requestedVersionId };
}

function normalizeResolveRequest(request) {
  if (typeof request === 'number') {
    if (!isNonNegativeSafeInteger(request)) return { ok: false, code: MANUAL_TUNING_REASONS.INVALID_TICK };
    return { ok: true, tick: request };
  }
  const inspected = inspectPlainRecord(request);
  if (!inspected.ok) {
    return { ok: false, code: MANUAL_TUNING_REASONS.INVALID_REQUEST, nested: [inspected.reason] };
  }
  for (const name of inspected.names) {
    if (name !== 'tick') {
      return { ok: false, code: PROFILE_REASONS.UNKNOWN_FIELD, nested: [PROFILE_REASONS.UNKNOWN_FIELD], field: name };
    }
  }
  const tick = inspected.fields.get('tick');
  if (!isNonNegativeSafeInteger(tick)) return { ok: false, code: MANUAL_TUNING_REASONS.INVALID_TICK };
  return { ok: true, tick };
}

/**
 * Create the manual tuning controller over one shared profile store and one
 * shared profile barrier. No progression, mission, evidence or learning-job
 * port is accepted (unknown options throw `ProfileValidationError`), and every
 * operation reports zero side-effect counters. `applyDraft(draft, { tick })`
 * validates/binds the draft to the current base, derives exactly one immutable
 * `MANUAL_TUNING` version and starts the barrier `RESTORE` transaction for that
 * version (returning `PENDING` for `tick + 1`); `resolvePending(tick)` commits
 * the epoch rotation once when `tick >= resolveAtTick`.
 */
export function createManualTuningController(options) {
  const config = validateControllerOptions(options);
  const { store, barrier, engineVersion } = config;

  let pendingApply = null;
  let disposed = false;
  const counters = {
    boundDrafts: 0,
    validations: 0,
    validDrafts: 0,
    invalidDrafts: 0,
    noDifferences: 0,
    staleRefusals: 0,
    cancelledDrafts: 0,
    rejectedCancels: 0,
    appliesRequested: 0,
    pendingCreated: 0,
    versionsCreated: 0,
    applied: 0,
    epochInvalidations: 0,
    deduplicated: 0,
    rejectedApplies: 0,
    segmentsClosed: 0,
    jobsCancelled: 0,
    disposed: 0,
  };

  function currentBaseFor(profileId) {
    if (!isBoundedId(profileId)) return null;
    if (config.getCurrentBaseVersionId !== null) {
      try {
        const value = config.getCurrentBaseVersionId(profileId);
        return isBoundedId(value) ? value : null;
      } catch {
        return null;
      }
    }
    try {
      const state = barrier.getState();
      if (!state || state.profileId !== profileId) return null;
      return isBoundedId(state.baseVersionId) ? state.baseVersionId : null;
    } catch {
      return null;
    }
  }

  function barrierPending() {
    if (typeof barrier.getPendingBarrier !== 'function') return null;
    try {
      return barrier.getPendingBarrier();
    } catch {
      return null;
    }
  }

  function checkBarrierIdentity(draft) {
    let state;
    try {
      state = barrier.getState();
    } catch {
      state = null;
    }
    if (!state || typeof state !== 'object') {
      return rejectedResult(PROFILE_REASONS.BASE_NOT_FOUND, {
        extras: { draftId: draft?.draftId ?? null, profileId: draft?.profileId ?? null },
      });
    }
    if (state.profileId === null || state.profileId === undefined) {
      return rejectedResult(PROFILE_REASONS.BASE_NOT_FOUND, {
        extras: { draftId: draft?.draftId ?? null, profileId: draft?.profileId ?? null },
      });
    }
    if (state.profileId !== draft.profileId) {
      return rejectedResult(PROFILE_REASONS.PROFILE_MISMATCH, {
        extras: {
          draftId: draft.draftId,
          profileId: draft.profileId,
          activeProfileId: state.profileId,
        },
      });
    }
    if (barrier.engineVersion && barrier.engineVersion !== draft.engineVersion) {
      return rejectedResult(PROFILE_REASONS.ENGINE_MISMATCH, {
        extras: { draftId: draft.draftId, profileId: draft.profileId },
      });
    }
    return null;
  }

  function validateCounted(result) {
    counters.validations += 1;
    if (result.ok) counters.validDrafts += 1;
    else if (result.status === MANUAL_TUNING_STATUSES.NO_DIFFERENCES) counters.noDifferences += 1;
    else if (result.status === MANUAL_TUNING_STATUSES.STALE_BASE) counters.staleRefusals += 1;
    else counters.invalidDrafts += 1;
    return result;
  }

  function recordPendingApply(draft, version, tick, barrierResult, requestedVersionId) {
    const resolveAtTick = isNonNegativeSafeInteger(barrierResult.resolveAtTick)
      ? barrierResult.resolveAtTick
      : tick + 1;
    const summary = deepFreeze({
      draftId: draft.draftId,
      draftFingerprint: draftFingerprint(draft),
      profileId: draft.profileId,
      baseVersionId: draft.baseVersionId,
      interventionId: draft.interventionId,
      requestedVersionId,
      versionId: version.versionId,
      versionChecksum: version.checksum,
      requestedAtTick: tick,
      resolveAtTick,
      barrierId: barrierResult.barrier?.barrierId ?? barrierResult.barrierId ?? null,
    });
    const result = acceptedResult(MANUAL_TUNING_STATUSES.PENDING, {
      pending: true,
      committed: false,
      applied: false,
      early: false,
      duplicate: false,
      deduplicated: false,
      created: true,
      versionCreated: true,
      profileId: draft.profileId,
      draftId: draft.draftId,
      interventionId: draft.interventionId,
      baseVersionId: draft.baseVersionId,
      previousBaseVersionId: draft.baseVersionId,
      versionId: version.versionId,
      version,
      versionChecksum: version.checksum,
      parameters: version.parameters,
      origin: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
      provenance: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
      storeEffect: 'NEW_VERSION',
      epochInvalidated: false,
      requestedAtTick: tick,
      resolveAtTick,
      learningEpoch: barrierResult.previousLearningEpoch ?? null,
      closedSegment: null,
      closedSegments: Object.freeze([]),
      openedSegment: null,
      cancelledJobs: 0,
      activation: null,
      barrier: barrierResult.barrier ?? null,
      barrierResult,
      pendingApply: summary,
    });
    pendingApply = deepFreeze({
      summary,
      result,
      version,
      request: { profileId: draft.profileId, versionId: version.versionId },
    });
    return result;
  }

  function makeAppliedResult(barrierResult, info, version) {
    const closedSegment = barrierResult.closedSegment ?? null;
    const closedSegments = closedSegment ? Object.freeze([closedSegment]) : Object.freeze([]);
    const epochInvalidated = barrierResult.ok === true && barrierResult.committed === true;
    return acceptedResult(MANUAL_TUNING_STATUSES.APPLIED, {
      pending: false,
      committed: true,
      applied: true,
      early: false,
      duplicate: false,
      deduplicated: false,
      created: true,
      versionCreated: true,
      profileId: info.profileId,
      draftId: info.draftId ?? null,
      interventionId: info.interventionId ?? null,
      baseVersionId: info.baseVersionId,
      previousBaseVersionId: barrierResult.previousBaseVersionId ?? info.baseVersionId,
      versionId: version.versionId,
      version,
      versionChecksum: version.checksum,
      parameters: version.parameters,
      origin: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
      provenance: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
      storeEffect: 'NEW_VERSION',
      epochInvalidated,
      previousLearningEpoch: barrierResult.previousLearningEpoch ?? null,
      learningEpoch: barrierResult.learningEpoch ?? null,
      closedSegment,
      closedSegments,
      closeReceipt: barrierResult.closeReceipt ?? null,
      openedSegment: barrierResult.openedSegment ?? null,
      cancelledJobs: typeof barrierResult.cancelledJobs === 'number'
        ? barrierResult.cancelledJobs
        : (typeof barrierResult.cancelled === 'number' ? barrierResult.cancelled : 0),
      activation: barrierResult.activation ?? null,
      activationReused: barrierResult.activationReused === true,
      invalidatedActivations: barrierResult.invalidatedActivations ?? 0,
      oldActivationSettlement: barrierResult.oldActivationSettlement ?? null,
      oldGeneration: barrierResult.oldGeneration ?? null,
      oldGenerationMarked: barrierResult.oldGenerationMarked === true,
      oldGenerationStatus: barrierResult.oldGenerationStatus ?? null,
      physicalStateUnchanged: barrierResult.physicalStateUnchanged ?? null,
      violations: barrierResult.violations ?? Object.freeze([]),
      rolledBack: barrierResult.rolledBack === true,
      rollbackExact: barrierResult.rollbackExact ?? null,
      barrierReason: barrierResult.barrierReason ?? null,
      activationOrigin: barrierResult.activationOrigin ?? null,
      path: barrierResult.path ?? null,
      barrier: barrierResult.barrier ?? null,
      barrierResult,
    });
  }

  function makeAlreadyAppliedResult(draft, existing, extras = {}) {
    return acceptedResult(MANUAL_TUNING_STATUSES.ALREADY_APPLIED, {
      pending: false,
      committed: extras.committed === true,
      applied: true,
      alreadyApplied: true,
      duplicate: true,
      deduplicated: true,
      created: false,
      versionCreated: false,
      profileId: draft.profileId,
      draftId: draft.draftId,
      interventionId: draft.interventionId,
      baseVersionId: draft.baseVersionId,
      previousBaseVersionId: draft.baseVersionId,
      versionId: existing.versionId,
      version: existing,
      versionChecksum: existing.checksum,
      parameters: existing.parameters,
      origin: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
      provenance: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
      storeEffect: 'NONE',
      epochInvalidated: false,
      learningEpoch: extras.learningEpoch ?? null,
      closedSegment: null,
      closedSegments: Object.freeze([]),
      openedSegment: null,
      cancelledJobs: 0,
      activation: null,
      barrier: null,
      barrierResult: null,
      pendingApply: null,
    });
  }

  function barrierFailureResult(barrierResult, info, version, created, tick) {
    const failed = barrierResult?.status === PROFILE_BARRIER_STATUSES.FAILED
      || barrierResult?.status === MANUAL_TUNING_STATUSES.FAILED;
    const code = barrierResult?.code ?? PROFILE_REASONS.ACTIVATION_REJECTED;
    const nested = Array.isArray(barrierResult?.nestedReasons)
      ? normalizeReasonList(barrierResult.nestedReasons.filter((item) => item !== code))
      : [];
    return rejectedResult(code, {
      status: failed ? MANUAL_TUNING_STATUSES.FAILED : MANUAL_TUNING_STATUSES.REJECTED,
      nestedReasons: nested,
      extras: {
        valid: true,
        pending: false,
        committed: false,
        applied: false,
        created,
        versionCreated: created,
        profileId: info.profileId,
        draftId: info.draftId ?? null,
        interventionId: info.interventionId ?? null,
        baseVersionId: info.baseVersionId,
        versionId: version?.versionId ?? null,
        version: version ?? null,
        versionChecksum: version?.checksum ?? null,
        parameters: version?.parameters ?? null,
        origin: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
        provenance: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
        storeEffect: created ? 'NEW_VERSION' : 'NONE',
        epochInvalidated: false,
        requestedAtTick: tick,
        closedSegment: barrierResult?.closedSegment ?? null,
        openedSegment: barrierResult?.openedSegment ?? null,
        closeReceipt: barrierResult?.closeReceipt ?? null,
        cancelledJobs: barrierResult?.cancelledJobs ?? 0,
        activation: barrierResult?.activation ?? null,
        activationReused: barrierResult?.activationReused === true,
        invalidatedActivations: barrierResult?.invalidatedActivations ?? 0,
        oldActivationSettlement: barrierResult?.oldActivationSettlement ?? null,
        oldGeneration: barrierResult?.oldGeneration ?? null,
        oldGenerationMarked: barrierResult?.oldGenerationMarked === true,
        oldGenerationStatus: barrierResult?.oldGenerationStatus ?? null,
        physicalStateUnchanged: barrierResult?.physicalStateUnchanged ?? null,
        rolledBack: barrierResult?.rolledBack ?? false,
        rollbackExact: barrierResult?.rollbackExact ?? null,
        violations: barrierResult?.violations ?? Object.freeze([]),
        detail: barrierResult?.detail ?? null,
        barrierResult: barrierResult ?? null,
      },
    });
  }

  function bindDraft(input = {}) {
    if (disposed) return rejectedResult(MANUAL_TUNING_REASONS.DISPOSED);
    const inspected = inspectPlainRecord(input);
    if (!inspected.ok) {
      return rejectedResult(MANUAL_TUNING_REASONS.INVALID_REQUEST, {
        nestedReasons: [inspected.reason],
      });
    }
    for (const name of inspected.names) {
      if (!BIND_FIELDS.has(name) && name !== 'baseVersionId') {
        return rejectedResult(PROFILE_REASONS.UNKNOWN_FIELD, {
          nestedReasons: [PROFILE_REASONS.UNKNOWN_FIELD],
          extras: { field: name },
        });
      }
    }
    const fields = inspected.fields;
    let profileId = fields.has('profileId') && fields.get('profileId') !== undefined && fields.get('profileId') !== null
      ? fields.get('profileId')
      : null;
    let baseVersionId = fields.has('baseVersionId')
      && fields.get('baseVersionId') !== undefined
      && fields.get('baseVersionId') !== null
      ? fields.get('baseVersionId')
      : null;
    let baseVersion = fields.has('baseVersion') && fields.get('baseVersion') !== undefined && fields.get('baseVersion') !== null
      ? fields.get('baseVersion')
      : null;
    if (profileId === null && baseVersion && typeof baseVersion === 'object') {
      profileId = baseVersion.profileId ?? null;
    }
    if (profileId === null && baseVersion === null) {
      try {
        profileId = barrier.getState()?.profileId ?? null;
      } catch {
        profileId = null;
      }
    }
    if (baseVersionId !== null && !isBoundedId(baseVersionId)) {
      return rejectedResult(PROFILE_REASONS.INVALID_VERSION_ID);
    }
    if (baseVersion !== null) {
      if (baseVersionId === null) baseVersionId = baseVersion.versionId ?? null;
      if (baseVersion.versionId !== baseVersionId) {
        return rejectedResult(PROFILE_REASONS.BASE_VERSION_MISMATCH);
      }
    } else {
      if (baseVersionId === null && profileId !== null) baseVersionId = currentBaseFor(profileId);
      if (!isBoundedId(baseVersionId)) {
        return rejectedResult(PROFILE_REASONS.BASE_NOT_FOUND);
      }
      baseVersion = store.getVersion(baseVersionId);
      if (!baseVersion) {
        return rejectedResult(PROFILE_REASONS.VERSION_NOT_FOUND, {
          nestedReasons: [PROFILE_REASONS.BASE_VERSION_MISSING],
        });
      }
    }
    const request = { baseVersion };
    if (profileId !== null) request.profileId = profileId;
    for (const name of ['engineVersion', 'values', 'draftId', 'interventionId', 'reason', 'requestedVersionId', 'createdAt', 'createdTick']) {
      if (fields.has(name)) request[name] = fields.get(name);
    }
    if (!fields.has('engineVersion') || fields.get('engineVersion') === null || fields.get('engineVersion') === undefined) {
      request.engineVersion = engineVersion;
    }
    const result = bindManualTuningDraft(request);
    if (result.ok) counters.boundDrafts += 1;
    return result;
  }

  function effectiveRequestedVersionId(draft, requestInfo) {
    return requestInfo.requestedVersionId !== null ? requestInfo.requestedVersionId : draft.requestedVersionId;
  }

  function pendingConflictFor(draft, requestInfo) {
    if (pendingApply === null) return null;
    const currentFingerprint = draftFingerprint(draft);
    const effectiveId = effectiveRequestedVersionId(draft, requestInfo);
    if (pendingApply.summary.draftId === draft.draftId
      && pendingApply.summary.draftFingerprint === currentFingerprint
      && pendingApply.summary.interventionId === draft.interventionId
      && pendingApply.summary.baseVersionId === draft.baseVersionId
      && pendingApply.summary.requestedVersionId === effectiveId) {
      return deepFreeze({
        ...pendingApply.result,
        duplicate: true,
        deduplicated: true,
        pending: true,
        early: false,
      });
    }
    return rejectedResult(MANUAL_TUNING_REASONS.APPLY_PENDING, {
      nestedReasons: [PROFILE_REASONS.CHANGE_PENDING],
      extras: {
        pending: true,
        pendingApply: pendingApply.summary,
        draftId: draft.draftId,
        versionCreated: false,
        storeEffect: 'NONE',
        epochInvalidated: false,
      },
    });
  }

  function updateDraft(draft, valuesInput) {
    if (disposed) return rejectedResult(MANUAL_TUNING_REASONS.DISPOSED);
    const inspectedDraft = inspectDraftRecord(draft);
    if (!inspectedDraft.ok) return invalidDraftResult(inspectedDraft);
    if (inspectedDraft.draft.state === MANUAL_TUNING_DRAFT_STATES.CANCELLED) {
      return rejectedResult(MANUAL_TUNING_REASONS.DRAFT_CANCELLED, {
        extras: { draftId: inspectedDraft.draft.draftId },
      });
    }
    if (pendingApply !== null) {
      if (pendingApply.summary.draftId === draft.draftId) {
        return rejectedResult(MANUAL_TUNING_REASONS.APPLY_PENDING, {
          nestedReasons: [PROFILE_REASONS.CHANGE_PENDING],
          extras: { pending: true, draftId: draft.draftId, pendingApply: pendingApply.summary },
        });
      }
    }
    const existing = store.getInterventionVersion(inspectedDraft.draft.profileId, inspectedDraft.draft.interventionId);
    if (existing) {
      return rejectedResult(MANUAL_TUNING_REASONS.DRAFT_ALREADY_APPLIED, {
        extras: {
          draftId: inspectedDraft.draft.draftId,
          profileId: inspectedDraft.draft.profileId,
          existingVersionId: existing.versionId,
        },
      });
    }
    return updateManualTuningDraft(draft, valuesInput);
  }

  function validateDraft(draft) {
    if (disposed) return rejectedResult(MANUAL_TUNING_REASONS.DISPOSED);
    const inspectedDraft = inspectDraftRecord(draft);
    if (!inspectedDraft.ok) return validateCounted(invalidDraftResult(inspectedDraft));
    if (inspectedDraft.draft.state !== MANUAL_TUNING_DRAFT_STATES.DRAFT) {
      return validateCounted(rejectedResult(MANUAL_TUNING_REASONS.DRAFT_CANCELLED, {
        nestedReasons: [MANUAL_TUNING_REASONS.DRAFT_CANCELLED],
        extras: {
          valid: false,
          draftId: inspectedDraft.draft.draftId,
          delta: null,
          changes: Object.freeze([]),
          changeCount: 0,
          storeEffect: 'NONE',
          versionCreated: false,
          epochInvalidated: false,
        },
      }));
    }
    const identityFailure = checkBarrierIdentity(inspectedDraft.draft);
    if (identityFailure) return validateCounted(identityFailure);
    const currentBase = currentBaseFor(inspectedDraft.draft.profileId);
    if (currentBase === null) {
      return validateCounted(rejectedResult(PROFILE_REASONS.BASE_NOT_FOUND, {
        extras: {
          valid: false,
          draftId: inspectedDraft.draft.draftId,
          profileId: inspectedDraft.draft.profileId,
          baseVersionId: inspectedDraft.draft.baseVersionId,
          delta: null,
          changes: Object.freeze([]),
          changeCount: 0,
          storeEffect: 'NONE',
          versionCreated: false,
          epochInvalidated: false,
        },
      }));
    }
    const storedBase = store.getVersion(inspectedDraft.draft.baseVersionId);
    if (!storedBase) {
      return validateCounted(rejectedResult(PROFILE_REASONS.VERSION_NOT_FOUND, {
        nestedReasons: [PROFILE_REASONS.BASE_VERSION_MISSING],
        extras: {
          valid: false,
          stale: true,
          draftId: inspectedDraft.draft.draftId,
          profileId: inspectedDraft.draft.profileId,
          baseVersionId: inspectedDraft.draft.baseVersionId,
          delta: null,
          changes: Object.freeze([]),
          changeCount: 0,
          storeEffect: 'NONE',
          versionCreated: false,
          epochInvalidated: false,
        },
      }));
    }
    const result = validateManualTuningDraft(draft, {
      currentBaseVersionId: currentBase,
      baseVersion: storedBase,
    });
    return validateCounted(result);
  }

  function applyDraft(draft, request) {
    if (disposed) return rejectedResult(MANUAL_TUNING_REASONS.DISPOSED);
    const requestInfo = normalizeApplyRequest(request);
    if (!requestInfo.ok) {
      return rejectedResult(requestInfo.code, {
        status: requestInfo.code === MANUAL_TUNING_REASONS.INVALID_TICK
          ? MANUAL_TUNING_STATUSES.INVALID
          : MANUAL_TUNING_STATUSES.REJECTED,
        nestedReasons: requestInfo.nested ?? [requestInfo.code],
        extras: {
          errors: requestInfo.field ? [{ reason: requestInfo.code, field: requestInfo.field }] : Object.freeze([]),
        },
      });
    }
    const inspectedDraft = inspectDraftRecord(draft);
    if (!inspectedDraft.ok) {
      counters.rejectedApplies += 1;
      return invalidDraftResult(inspectedDraft);
    }
    const bound = inspectedDraft.draft;
    if (bound.state !== MANUAL_TUNING_DRAFT_STATES.DRAFT) {
      counters.rejectedApplies += 1;
      return rejectedResult(MANUAL_TUNING_REASONS.DRAFT_CANCELLED, {
        nestedReasons: [MANUAL_TUNING_REASONS.DRAFT_CANCELLED],
        extras: {
          draftId: bound.draftId,
          profileId: bound.profileId,
          baseVersionId: bound.baseVersionId,
          versionCreated: false,
          storeEffect: 'NONE',
          epochInvalidated: false,
        },
      });
    }
    if (pendingApply !== null) {
      const conflict = pendingConflictFor(draft, requestInfo);
      if (conflict !== null) {
        if (conflict.ok === true) counters.deduplicated += 1;
        else counters.rejectedApplies += 1;
        return conflict;
      }
    }
    if (barrierPending() !== null) {
      counters.rejectedApplies += 1;
      return rejectedResult(PROFILE_REASONS.CHANGE_PENDING, {
        nestedReasons: [PROFILE_REASONS.CHANGE_PENDING],
        extras: {
          pending: true,
          pendingApply: pendingApply ? pendingApply.summary : null,
          draftId: bound.draftId,
        },
      });
    }
    const identityFailure = checkBarrierIdentity(bound);
    if (identityFailure) {
      counters.rejectedApplies += 1;
      return identityFailure;
    }

    const pureValidation = validateManualTuningDraft(draft);
    if (!pureValidation.ok) {
      validateCounted(pureValidation);
      counters.rejectedApplies += 1;
      return pureValidation;
    }

    const existing = store.getInterventionVersion(bound.profileId, bound.interventionId);
    if (existing) {
      if (existingVersionMatchesDraft(existing, bound, pureValidation)) {
        counters.deduplicated += 1;
        let learningEpoch = null;
        try {
          learningEpoch = barrier.getState()?.learningEpoch ?? null;
        } catch {
          learningEpoch = null;
        }
        return makeAlreadyAppliedResult(bound, existing, { learningEpoch });
      }
      const existingCurrentBase = currentBaseFor(bound.profileId);
      if (existingCurrentBase !== null && existingCurrentBase !== bound.baseVersionId) {
        counters.staleRefusals += 1;
        counters.rejectedApplies += 1;
        return rejectedResult(MANUAL_TUNING_REASONS.STALE_BASE, {
          status: MANUAL_TUNING_STATUSES.STALE_BASE,
          nestedReasons: [PROFILE_REASONS.BASE_VERSION_MISMATCH],
          errors: [{ reason: MANUAL_TUNING_REASONS.STALE_BASE, field: 'baseVersionId' }],
          extras: {
            valid: false,
            stale: true,
            draftId: bound.draftId,
            profileId: bound.profileId,
            baseVersionId: bound.baseVersionId,
            currentBaseVersionId: existingCurrentBase,
            interventionId: bound.interventionId,
            existingVersionId: existing.versionId,
            versionCreated: false,
            storeEffect: 'NONE',
            epochInvalidated: false,
          },
        });
      }
      counters.rejectedApplies += 1;
      return rejectedResult(PROFILE_REASONS.INTERVENTION_CONFLICT, {
        nestedReasons: [PROFILE_REASONS.INTERVENTION_CONFLICT],
        extras: {
          draftId: bound.draftId,
          profileId: bound.profileId,
          interventionId: bound.interventionId,
          existingVersionId: existing.versionId,
          versionCreated: false,
          storeEffect: 'NONE',
          epochInvalidated: false,
        },
      });
    }

    const currentBase = currentBaseFor(bound.profileId);
    if (currentBase === null) {
      counters.staleRefusals += 1;
      counters.rejectedApplies += 1;
      return rejectedResult(PROFILE_REASONS.BASE_NOT_FOUND, {
        extras: {
          draftId: bound.draftId,
          profileId: bound.profileId,
          baseVersionId: bound.baseVersionId,
          stale: true,
          versionCreated: false,
          storeEffect: 'NONE',
          epochInvalidated: false,
        },
      });
    }
    if (currentBase !== bound.baseVersionId) {
      counters.staleRefusals += 1;
      counters.rejectedApplies += 1;
      return rejectedResult(MANUAL_TUNING_REASONS.STALE_BASE, {
        status: MANUAL_TUNING_STATUSES.STALE_BASE,
        nestedReasons: [PROFILE_REASONS.BASE_VERSION_MISMATCH],
        errors: [{ reason: MANUAL_TUNING_REASONS.STALE_BASE, field: 'baseVersionId' }],
        extras: {
          valid: false,
          stale: true,
          draftId: bound.draftId,
          profileId: bound.profileId,
          baseVersionId: bound.baseVersionId,
          currentBaseVersionId: currentBase,
          interventionId: bound.interventionId,
          versionCreated: false,
          storeEffect: 'NONE',
          epochInvalidated: false,
        },
      });
    }
    const storedBase = store.getVersion(bound.baseVersionId);
    if (!storedBase) {
      counters.staleRefusals += 1;
      counters.rejectedApplies += 1;
      return rejectedResult(PROFILE_REASONS.VERSION_NOT_FOUND, {
        nestedReasons: [PROFILE_REASONS.BASE_VERSION_MISSING],
        extras: {
          stale: true,
          draftId: bound.draftId,
          profileId: bound.profileId,
          baseVersionId: bound.baseVersionId,
          versionCreated: false,
          storeEffect: 'NONE',
          epochInvalidated: false,
        },
      });
    }
    const baseChecksum = verifyProfileVersionChecksum(storedBase);
    if (!baseChecksum.ok) {
      counters.rejectedApplies += 1;
      return rejectedResult(baseChecksum.reason ?? PROFILE_REASONS.CHECKSUM_MISMATCH, {
        nestedReasons: [PROFILE_REASONS.CHECKSUM_MISMATCH],
        extras: {
          stale: true,
          draftId: bound.draftId,
          profileId: bound.profileId,
          baseVersionId: bound.baseVersionId,
          versionCreated: false,
          storeEffect: 'NONE',
          epochInvalidated: false,
        },
      });
    }
    if (storedBase.profileId !== bound.profileId) {
      counters.rejectedApplies += 1;
      return rejectedResult(PROFILE_REASONS.PROFILE_MISMATCH, {
        extras: { draftId: bound.draftId, profileId: bound.profileId, baseVersionId: bound.baseVersionId },
      });
    }
    if (storedBase.engineVersion !== bound.engineVersion) {
      counters.rejectedApplies += 1;
      return rejectedResult(PROFILE_REASONS.ENGINE_MISMATCH, {
        extras: { draftId: bound.draftId, profileId: bound.profileId, baseVersionId: bound.baseVersionId },
      });
    }
    if (storedBase.checksum !== bound.baseChecksum
      || !valuesMatchBaseParameters(storedBase.parameters, bound.baseParameters)) {
      counters.staleRefusals += 1;
      counters.rejectedApplies += 1;
      return rejectedResult(MANUAL_TUNING_REASONS.STALE_BASE, {
        status: MANUAL_TUNING_STATUSES.STALE_BASE,
        nestedReasons: [PROFILE_REASONS.CHECKSUM_MISMATCH],
        extras: {
          stale: true,
          draftId: bound.draftId,
          profileId: bound.profileId,
          baseVersionId: bound.baseVersionId,
          versionCreated: false,
          storeEffect: 'NONE',
          epochInvalidated: false,
        },
      });
    }

    const validation = validateCounted(validateManualTuningDraft(draft, {
      currentBaseVersionId: currentBase,
      baseVersion: storedBase,
    }));
    if (!validation.ok) {
      counters.rejectedApplies += 1;
      return validation;
    }

    const requestedVersionId = requestInfo.requestedVersionId !== null
      ? requestInfo.requestedVersionId
      : bound.requestedVersionId;
    if (requestInfo.requestedVersionId !== null
      && bound.requestedVersionId !== null
      && requestInfo.requestedVersionId !== bound.requestedVersionId) {
      counters.rejectedApplies += 1;
      return rejectedResult(MANUAL_TUNING_REASONS.INVALID_REQUEST, {
        extras: { field: 'requestedVersionId' },
      });
    }
    if (requestedVersionId !== null && requestedVersionId === bound.baseVersionId) {
      counters.rejectedApplies += 1;
      return rejectedResult(PROFILE_REASONS.SELF_PARENT, {
        extras: { field: 'requestedVersionId' },
      });
    }
    const deltaForStore = { ...validation.delta };
    if (requestedVersionId !== null) deltaForStore.profileVersionId = requestedVersionId;
    if (bound.createdAt !== null) deltaForStore.createdAt = bound.createdAt;
    if (bound.createdTick !== null) deltaForStore.createdTick = bound.createdTick;

    counters.appliesRequested += 1;
    let storeResult;
    try {
      storeResult = store.derive(deltaForStore);
    } catch (error) {
      counters.rejectedApplies += 1;
      return rejectedResult(PROFILE_REASONS.DELTA_VALIDATOR_ERROR, {
        status: MANUAL_TUNING_STATUSES.FAILED,
        extras: {
          draftId: bound.draftId,
          profileId: bound.profileId,
          detail: typeof error?.message === 'string' ? error.message.slice(0, MANUAL_TUNING_LIMITS.reasonCodeUnits) : null,
          versionCreated: false,
          storeEffect: 'NONE',
          epochInvalidated: false,
        },
      });
    }
    if (!storeResult || storeResult.ok !== true) {
      const code = storeResult?.code ?? PROFILE_REASONS.INVALID_DELTA;
      const nestedSource = Array.isArray(storeResult?.nestedReasons)
        ? storeResult.nestedReasons
        : (Array.isArray(storeResult?.validatorReasons)
          ? storeResult.validatorReasons
          : (Array.isArray(storeResult?.reasons) ? storeResult.reasons : []));
      const nested = normalizeReasonList(nestedSource.filter((item) => item !== code));
      counters.rejectedApplies += 1;
      return rejectedResult(code, {
        nestedReasons: nested,
        errors: extractErrorMessages(storeResult?.errors ?? []),
        extras: {
          valid: true,
          draftId: bound.draftId,
          profileId: bound.profileId,
          baseVersionId: bound.baseVersionId,
          interventionId: bound.interventionId,
          versionCreated: false,
          created: false,
          versionId: null,
          version: null,
          storeEffect: 'NONE',
          epochInvalidated: false,
          storeResult: storeResult ?? null,
        },
      });
    }
    const version = storeResult.version;
    if (storeResult.created !== true || storeResult.deduplicated === true) {
      counters.deduplicated += 1;
      let learningEpoch = null;
      try {
        learningEpoch = barrier.getState()?.learningEpoch ?? null;
      } catch {
        learningEpoch = null;
      }
      return makeAlreadyAppliedResult(bound, version, {
        learningEpoch,
        committed: barrier.getState()?.baseVersionId === version.versionId,
      });
    }
    counters.versionsCreated += 1;
    let barrierResult;
    try {
      barrierResult = barrier.restore({
        tick: requestInfo.tick,
        profileId: bound.profileId,
        versionId: version.versionId,
      });
    } catch (error) {
      counters.rejectedApplies += 1;
      return rejectedResult(PROFILE_REASONS.ACTIVATION_REJECTED, {
        status: MANUAL_TUNING_STATUSES.FAILED,
        extras: {
          valid: true,
          pending: false,
          committed: false,
          applied: false,
          created: true,
          versionCreated: true,
          draftId: bound.draftId,
          profileId: bound.profileId,
          baseVersionId: bound.baseVersionId,
          interventionId: bound.interventionId,
          versionId: version.versionId,
          version,
          versionChecksum: version.checksum,
          parameters: version.parameters,
          storeEffect: 'NEW_VERSION',
          epochInvalidated: false,
          detail: typeof error?.message === 'string' ? error.message.slice(0, MANUAL_TUNING_LIMITS.reasonCodeUnits) : null,
          barrierResult: null,
        },
      });
    }
    if (barrierResult && barrierResult.ok === true
      && barrierResult.status === PROFILE_BARRIER_STATUSES.PENDING
      && barrierResult.pending === true) {
      counters.pendingCreated += 1;
      return recordPendingApply(bound, version, requestInfo.tick, barrierResult, requestedVersionId);
    }
    if (barrierResult && barrierResult.ok === true
      && (barrierResult.status === PROFILE_BARRIER_STATUSES.COMMITTED || barrierResult.committed === true)) {
      counters.applied += 1;
      counters.epochInvalidations += 1;
      if (barrierResult.closedSegment) counters.segmentsClosed += 1;
      const cancelledJobs = typeof barrierResult.cancelledJobs === 'number'
        ? barrierResult.cancelledJobs
        : (typeof barrierResult.cancelled === 'number' ? barrierResult.cancelled : 0);
      counters.jobsCancelled += cancelledJobs;
      return makeAppliedResult(barrierResult, bound, version);
    }
    if (barrierResult && barrierResult.ok === true
      && (barrierResult.status === PROFILE_REASONS.ALREADY_ACTIVE
        || barrierResult.status === PROFILE_REASONS.SAME_TARGET)) {
      counters.deduplicated += 1;
      return acceptedResult(MANUAL_TUNING_STATUSES.ALREADY_APPLIED, {
        pending: false,
        committed: false,
        applied: true,
        alreadyApplied: true,
        duplicate: true,
        deduplicated: true,
        created: true,
        versionCreated: true,
        profileId: bound.profileId,
        draftId: bound.draftId,
        interventionId: bound.interventionId,
        baseVersionId: bound.baseVersionId,
        versionId: version.versionId,
        version,
        versionChecksum: version.checksum,
        parameters: version.parameters,
        origin: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
        provenance: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
        storeEffect: 'NEW_VERSION',
        epochInvalidated: false,
        learningEpoch: barrierResult.learningEpoch ?? null,
        closedSegment: null,
        closedSegments: Object.freeze([]),
        openedSegment: null,
        cancelledJobs: 0,
        activation: null,
        barrier: barrierResult.barrier ?? null,
        barrierResult,
      });
    }
    counters.rejectedApplies += 1;
    return barrierFailureResult(barrierResult, bound, version, true, requestInfo.tick);
  }

  function resolvePending(request) {
    if (disposed) return rejectedResult(MANUAL_TUNING_REASONS.DISPOSED);
    const requestInfo = normalizeResolveRequest(request);
    if (!requestInfo.ok) {
      return rejectedResult(requestInfo.code, {
        status: MANUAL_TUNING_STATUSES.INVALID,
        nestedReasons: requestInfo.nested ?? [requestInfo.code],
        extras: {
          errors: requestInfo.field ? [{ reason: requestInfo.code, field: requestInfo.field }] : Object.freeze([]),
        },
      });
    }
    if (pendingApply === null) {
      return rejectedResult(MANUAL_TUNING_REASONS.NO_PENDING_APPLY, {
        nestedReasons: [MANUAL_TUNING_REASONS.NO_PENDING_APPLY],
        extras: {
          pending: false,
          pendingApply: null,
          versionCreated: false,
          storeEffect: 'NONE',
          epochInvalidated: false,
        },
      });
    }
    const pending = pendingApply;
    if (requestInfo.tick < pending.summary.resolveAtTick) {
      return deepFreeze({
        ...pending.result,
        duplicate: true,
        deduplicated: true,
        early: true,
        checkedTick: requestInfo.tick,
      });
    }
    let barrierResult;
    try {
      barrierResult = barrier.restore({
        tick: requestInfo.tick,
        profileId: pending.request.profileId,
        versionId: pending.request.versionId,
      });
    } catch (error) {
      let stillPending = barrierPending() !== null;
      if (!stillPending) pendingApply = null;
      counters.rejectedApplies += 1;
      return rejectedResult(PROFILE_REASONS.ACTIVATION_REJECTED, {
        status: MANUAL_TUNING_STATUSES.FAILED,
        extras: {
          valid: true,
          pending: stillPending,
          committed: false,
          applied: false,
          created: true,
          versionCreated: true,
          draftId: pending.summary.draftId,
          profileId: pending.summary.profileId,
          baseVersionId: pending.summary.baseVersionId,
          interventionId: pending.summary.interventionId,
          versionId: pending.summary.versionId,
          version: pending.version,
          versionChecksum: pending.summary.versionChecksum,
          parameters: pending.version.parameters,
          storeEffect: 'NEW_VERSION',
          epochInvalidated: false,
          detail: typeof error?.message === 'string' ? error.message.slice(0, MANUAL_TUNING_LIMITS.reasonCodeUnits) : null,
          pendingApply: stillPending ? pending.summary : null,
          barrierResult: null,
        },
      });
    }
    if (barrierResult && barrierResult.ok === true
      && barrierResult.status === PROFILE_BARRIER_STATUSES.PENDING
      && barrierResult.pending === true) {
      return deepFreeze({
        ...pending.result,
        duplicate: false,
        deduplicated: false,
        early: true,
        checkedTick: requestInfo.tick,
      });
    }
    if (barrierResult && barrierResult.ok === true
      && (barrierResult.status === PROFILE_BARRIER_STATUSES.COMMITTED || barrierResult.committed === true)) {
      pendingApply = null;
      counters.applied += 1;
      counters.epochInvalidations += 1;
      if (barrierResult.closedSegment) counters.segmentsClosed += 1;
      const cancelledJobs = typeof barrierResult.cancelledJobs === 'number'
        ? barrierResult.cancelledJobs
        : (typeof barrierResult.cancelled === 'number' ? barrierResult.cancelled : 0);
      counters.jobsCancelled += cancelledJobs;
      const freshVersion = store.getVersion(pending.summary.versionId) ?? pending.version;
      const info = {
        profileId: pending.summary.profileId,
        draftId: pending.summary.draftId,
        interventionId: pending.summary.interventionId,
        baseVersionId: pending.summary.baseVersionId,
      };
      const result = makeAppliedResult(barrierResult, info, freshVersion);
      return deepFreeze({
        ...result,
        requestedAtTick: pending.summary.requestedAtTick,
        resolvedAtTick: requestInfo.tick,
      });
    }
    pendingApply = null;
    counters.rejectedApplies += 1;
    const info = {
      profileId: pending.summary.profileId,
      draftId: pending.summary.draftId,
      interventionId: pending.summary.interventionId,
      baseVersionId: pending.summary.baseVersionId,
    };
    return barrierFailureResult(barrierResult, info, pending.version, true, pending.summary.requestedAtTick);
  }

  function cancelDraft(draft) {
    if (disposed) return rejectedResult(MANUAL_TUNING_REASONS.DISPOSED);
    const inspectedDraft = inspectDraftRecord(draft);
    if (!inspectedDraft.ok) {
      counters.rejectedCancels += 1;
      return invalidDraftResult(inspectedDraft, { status: MANUAL_TUNING_STATUSES.REJECTED });
    }
    const bound = inspectedDraft.draft;
    if (pendingApply !== null && pendingApply.summary.draftId === bound.draftId
      && pendingApply.summary.profileId === bound.profileId) {
      counters.rejectedCancels += 1;
      return rejectedResult(MANUAL_TUNING_REASONS.APPLY_PENDING, {
        nestedReasons: [PROFILE_REASONS.CHANGE_PENDING],
        extras: {
          cancelled: false,
          pending: true,
          draftId: bound.draftId,
          profileId: bound.profileId,
          pendingApply: pendingApply.summary,
          versionCreated: false,
          storeEffect: 'NONE',
          epochInvalidated: false,
        },
      });
    }
    if (bound.state === MANUAL_TUNING_DRAFT_STATES.DRAFT) {
      const existing = store.getInterventionVersion(bound.profileId, bound.interventionId);
      if (existing) {
        counters.rejectedCancels += 1;
        return rejectedResult(MANUAL_TUNING_REASONS.DRAFT_ALREADY_APPLIED, {
          nestedReasons: [MANUAL_TUNING_REASONS.DRAFT_ALREADY_APPLIED],
          extras: {
            cancelled: false,
            draftId: bound.draftId,
            profileId: bound.profileId,
            baseVersionId: bound.baseVersionId,
            interventionId: bound.interventionId,
            existingVersionId: existing.versionId,
            versionCreated: false,
            storeEffect: 'NONE',
            epochInvalidated: false,
          },
        });
      }
    }
    const result = cancelManualTuningDraft(draft);
    if (result.ok === true) counters.cancelledDrafts += 1;
    else counters.rejectedCancels += 1;
    return result;
  }

  function getPendingApply() {
    return pendingApply ? pendingApply.summary : null;
  }

  function stats() {
    return deepFreeze({
      version: MANUAL_TUNING_VERSION,
      profilesVersion: PROFILES_VERSION,
      engineVersion,
      disposed,
      pending: pendingApply !== null,
      pendingApply: pendingApply ? pendingApply.summary : null,
      boundDrafts: counters.boundDrafts,
      validations: counters.validations,
      validDrafts: counters.validDrafts,
      invalidDrafts: counters.invalidDrafts,
      noDifferences: counters.noDifferences,
      staleRefusals: counters.staleRefusals,
      cancelledDrafts: counters.cancelledDrafts,
      rejectedCancels: counters.rejectedCancels,
      appliesRequested: counters.appliesRequested,
      pendingCreated: counters.pendingCreated,
      versionsCreated: counters.versionsCreated,
      applied: counters.applied,
      epochInvalidations: counters.epochInvalidations,
      deduplicated: counters.deduplicated,
      rejectedApplies: counters.rejectedApplies,
      segmentsClosed: counters.segmentsClosed,
      jobsCancelled: counters.jobsCancelled,
      ...sideEffectFields(),
    });
  }

  function dispose() {
    if (disposed) {
      return deepFreeze({
        ok: true,
        accepted: true,
        status: MANUAL_TUNING_STATUSES.DISPOSED,
        code: null,
        reason: null,
        reasons: Object.freeze([]),
        disposed: true,
        alreadyDisposed: true,
        removedPending: 0,
        ...sideEffectFields(),
      });
    }
    const removedPending = pendingApply ? 1 : 0;
    pendingApply = null;
    disposed = true;
    counters.disposed = 1;
    return deepFreeze({
      ok: true,
      accepted: true,
      status: MANUAL_TUNING_STATUSES.DISPOSED,
      code: null,
      reason: null,
      reasons: Object.freeze([]),
      disposed: true,
      alreadyDisposed: false,
      removedPending,
      ...sideEffectFields(),
    });
  }

  return Object.freeze({
    version: MANUAL_TUNING_VERSION,
    engineVersion,
    bindDraft,
    updateDraft,
    updateValue(draft, key, value) {
      if (disposed) return rejectedResult(MANUAL_TUNING_REASONS.DISPOSED);
      if (!isBoundedId(key, MANUAL_TUNING_LIMITS.idCodeUnits)) {
        return rejectedResult(PROFILE_REASONS.INVALID_KEY, { extras: { field: 'key' } });
      }
      return updateDraft(draft, { [key]: value });
    },
    resetValue(draft, key) {
      if (disposed) return rejectedResult(MANUAL_TUNING_REASONS.DISPOSED);
      return resetManualTuningValue(draft, key);
    },
    validateDraft,
    cancelDraft,
    applyDraft,
    resolvePending,
    getPendingApply,
    isDisposed: () => disposed,
    stats,
    dispose,
  });
}
