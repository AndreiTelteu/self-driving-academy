/**
 * Pure policy-profile compilation for autonomy policy consumers (PBI 303).
 *
 * Contract: `compilePolicyProfile(profile, { requiredKeys, expectedVersionId,
 * expectedProfileId, verifyChecksum })` validates a published profile version
 * against the real PBI 293 catalog and returns a frozen, fail-closed result.
 * It enforces bounded identities/evidence maps/source lists, catalog schema,
 * catalog version and SI units when present, checksum verification when a
 * checksum is present, known V1 keys only, finite in-range values, duplicate
 * key refusal and presence of every required key. Missing values are never
 * replaced by hardcoded defaults. `readRequiredProfileParameters` projects the
 * required keys into `parameters` for cruise, following and longitudinal
 * policy consumers. Bad profile data produces a closed diagnostic result; it
 * never throws for malformed profile content.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, Three.js, wall clock,
 * timers, network or unseeded randomness; outputs are deeply frozen; inputs
 * are never mutated.
 * Exports: `POLICY_PROFILE_VERSION`, `POLICY_PROFILE_LIMITS`,
 * `POLICY_PROFILE_REASONS`, `compilePolicyProfile`,
 * `readRequiredProfileParameters`.
 */
import {
  PARAMETER_CATALOG_VERSION,
  PARAMETER_SCHEMA_VERSION,
  PARAMETER_UNITS,
  isV1ParameterKey,
  validateParameterValue,
} from '../parameters.js';
import { verifyProfileVersionChecksum } from '../profiles.js';

export const POLICY_PROFILE_VERSION = '303-policy-profile-v1';

export const POLICY_PROFILE_LIMITS = Object.freeze({
  maxParameters: 80,
  maxEvidenceMaps: 80,
  maxSourceIds: 1024,
  maxEvidenceContexts: 32,
  maxIdLength: 256,
  maxVersionLength: 128,
  maxStringLength: 1024,
});

export const POLICY_PROFILE_REASONS = Object.freeze({
  OK: 'OK',
  PROFILE_INVALID: 'PROFILE_INVALID',
  PROFILE_MISSING: 'PROFILE_MISSING',
  PROFILE_VERSION_MISSING: 'PROFILE_VERSION_MISSING',
  PROFILE_VERSION_MISMATCH: 'PROFILE_VERSION_MISMATCH',
  PROFILE_ID_MISMATCH: 'PROFILE_ID_MISMATCH',
  PROFILE_CHECKSUM_MISMATCH: 'PROFILE_CHECKSUM_MISMATCH',
  SCHEMA_VERSION_UNSUPPORTED: 'SCHEMA_VERSION_UNSUPPORTED',
  CATALOG_VERSION_UNSUPPORTED: 'CATALOG_VERSION_UNSUPPORTED',
  UNITS_UNSUPPORTED: 'UNITS_UNSUPPORTED',
  PARAMETERS_INVALID: 'PARAMETERS_INVALID',
  PARAMETER_LIMIT: 'PARAMETER_LIMIT',
  DUPLICATE_KEY: 'DUPLICATE_KEY',
  KEY_UNKNOWN: 'KEY_UNKNOWN',
  KEY_EXTENSION_STAGE: 'KEY_EXTENSION_STAGE',
  VALUE_NOT_FINITE: 'VALUE_NOT_FINITE',
  VALUE_OUT_OF_RANGE: 'VALUE_OUT_OF_RANGE',
  UNIT_MISMATCH: 'UNIT_MISMATCH',
  MISSING_PARAMETER: 'MISSING_PARAMETER',
  EVIDENCE_INVALID: 'EVIDENCE_INVALID',
  SOURCE_IDS_INVALID: 'SOURCE_IDS_INVALID',
});

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function inspectPlainRecord(value) {
  if (!isPlainObject(value)) return null;
  if (Object.getOwnPropertySymbols(value).length) return null;
  const keys = Object.keys(value);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return null;
  }
  return keys;
}

function isBoundedString(value, maxLength = POLICY_PROFILE_LIMITS.maxIdLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value);
}

function failure(reason, extras = {}) {
  const errors = extras.errors ?? Object.freeze([]);
  return deepFreeze({
    ok: false,
    status: 'INVALID',
    reason,
    profileId: extras.profileId ?? null,
    versionId: extras.versionId ?? null,
    parameters: null,
    values: null,
    keys: null,
    field: extras.field ?? null,
    key: extras.key ?? null,
    errors,
  });
}

function validateOptions(options) {
  if (!isPlainObject(options)) throw new TypeError('compilePolicyProfile options: expected a plain object');
  const allowed = ['requiredKeys', 'expectedVersionId', 'expectedProfileId', 'verifyChecksum'];
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) throw new TypeError(`compilePolicyProfile options: unknown field "${key}"`);
  }
  let requiredKeys = [];
  if (options.requiredKeys !== undefined) {
    if (!Array.isArray(options.requiredKeys)) {
      throw new TypeError('compilePolicyProfile options.requiredKeys: expected an array');
    }
    const seen = new Set();
    requiredKeys = [];
    for (let index = 0; index < options.requiredKeys.length; index++) {
      const key = options.requiredKeys[index];
      if (typeof key !== 'string' || key.length === 0) {
        throw new TypeError(`compilePolicyProfile options.requiredKeys[${index}]: expected a non-empty string`);
      }
      if (!isV1ParameterKey(key)) {
        throw new RangeError(`compilePolicyProfile options.requiredKeys[${index}]: unknown V1 parameter "${key}"`);
      }
      if (seen.has(key)) {
        throw new RangeError(`compilePolicyProfile options.requiredKeys: duplicate key "${key}"`);
      }
      seen.add(key);
      requiredKeys.push(key);
    }
  }
  let expectedVersionId = null;
  if (options.expectedVersionId !== undefined && options.expectedVersionId !== null) {
    if (!isBoundedString(options.expectedVersionId, POLICY_PROFILE_LIMITS.maxVersionLength)) {
      throw new RangeError('compilePolicyProfile options.expectedVersionId: invalid version id');
    }
    expectedVersionId = options.expectedVersionId;
  }
  let expectedProfileId = null;
  if (options.expectedProfileId !== undefined && options.expectedProfileId !== null) {
    if (!isBoundedString(options.expectedProfileId, POLICY_PROFILE_LIMITS.maxIdLength)) {
      throw new RangeError('compilePolicyProfile options.expectedProfileId: invalid profile id');
    }
    expectedProfileId = options.expectedProfileId;
  }
  let verifyChecksum = true;
  if (options.verifyChecksum !== undefined) {
    if (typeof options.verifyChecksum !== 'boolean') {
      throw new TypeError('compilePolicyProfile options.verifyChecksum: expected a boolean');
    }
    verifyChecksum = options.verifyChecksum;
  }
  return { requiredKeys, expectedVersionId, expectedProfileId, verifyChecksum };
}

function validateEvidenceBounds(profile, profileId, versionId) {
  if (Object.prototype.hasOwnProperty.call(profile, 'evidenceByParameter')
    && profile.evidenceByParameter !== undefined
    && profile.evidenceByParameter !== null) {
    const evidence = profile.evidenceByParameter;
    let entries = null;
    if (Array.isArray(evidence)) {
      if (evidence.length > POLICY_PROFILE_LIMITS.maxEvidenceMaps) {
        return failure(POLICY_PROFILE_REASONS.EVIDENCE_INVALID, {
          profileId, versionId, field: 'evidenceByParameter',
        });
      }
      entries = evidence;
    } else if (isPlainObject(evidence)) {
      const keys = inspectPlainRecord(evidence);
      if (!keys || keys.length > POLICY_PROFILE_LIMITS.maxEvidenceMaps) {
        return failure(POLICY_PROFILE_REASONS.EVIDENCE_INVALID, {
          profileId, versionId, field: 'evidenceByParameter',
        });
      }
      entries = keys.map((key) => evidence[key]);
    } else {
      return failure(POLICY_PROFILE_REASONS.EVIDENCE_INVALID, {
        profileId, versionId, field: 'evidenceByParameter',
      });
    }
    for (const entry of entries) {
      if (!isPlainObject(entry)) {
        return failure(POLICY_PROFILE_REASONS.EVIDENCE_INVALID, {
          profileId, versionId, field: 'evidenceByParameter',
        });
      }
      const entryKeys = inspectPlainRecord(entry);
      if (!entryKeys) {
        return failure(POLICY_PROFILE_REASONS.EVIDENCE_INVALID, {
          profileId, versionId, field: 'evidenceByParameter',
        });
      }
      if (Object.prototype.hasOwnProperty.call(entry, 'contexts')) {
        if (!Array.isArray(entry.contexts)
          || entry.contexts.length > POLICY_PROFILE_LIMITS.maxEvidenceContexts) {
          return failure(POLICY_PROFILE_REASONS.EVIDENCE_INVALID, {
            profileId, versionId, field: 'evidenceByParameter.contexts',
          });
        }
      }
      for (const name of entryKeys) {
        const value = entry[name];
        if (typeof value === 'string' && value.length > POLICY_PROFILE_LIMITS.maxStringLength) {
          return failure(POLICY_PROFILE_REASONS.EVIDENCE_INVALID, {
            profileId, versionId, field: `evidenceByParameter.${name}`,
          });
        }
      }
    }
  }
  for (const field of ['sourceSegmentIds', 'sourceInterventionIds']) {
    if (!Object.prototype.hasOwnProperty.call(profile, field)
      || profile[field] === undefined
      || profile[field] === null) {
      continue;
    }
    const list = profile[field];
    if (!Array.isArray(list) || list.length > POLICY_PROFILE_LIMITS.maxSourceIds) {
      return failure(POLICY_PROFILE_REASONS.SOURCE_IDS_INVALID, {
        profileId, versionId, field,
      });
    }
    for (let index = 0; index < list.length; index++) {
      if (!isBoundedString(list[index], POLICY_PROFILE_LIMITS.maxIdLength)) {
        return failure(POLICY_PROFILE_REASONS.SOURCE_IDS_INVALID, {
          profileId, versionId, field: `${field}[${index}]`,
        });
      }
    }
  }
  return null;
}

function validateParameters(profile, requiredKeys, profileId, versionId) {
  if (!Object.prototype.hasOwnProperty.call(profile, 'parameters')
    || profile.parameters === undefined
    || profile.parameters === null) {
    return { failure: failure(POLICY_PROFILE_REASONS.PARAMETERS_INVALID, {
      profileId, versionId, field: 'parameters',
    }) };
  }
  const raw = profile.parameters;
  const parameters = {};
  const seen = new Set();
  const addEntry = (key, value, unitProvided, unit, field) => {
    if (typeof key !== 'string' || key.length === 0 || RESERVED_KEYS.has(key)) {
      return failure(POLICY_PROFILE_REASONS.KEY_UNKNOWN, {
        profileId, versionId, key: typeof key === 'string' ? key : null, field,
      });
    }
    if (seen.has(key)) {
      return failure(POLICY_PROFILE_REASONS.DUPLICATE_KEY, {
        profileId, versionId, key, field,
      });
    }
    seen.add(key);
    const options = unitProvided ? { unit, requireUnit: true } : {};
    const checked = validateParameterValue(key, value, options);
    if (!checked.ok) {
      return failure(checked.reason, {
        profileId, versionId, key, field,
      });
    }
    parameters[key] = cleanZero(checked.value);
    return null;
  };

  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      return { failure: failure(POLICY_PROFILE_REASONS.PARAMETERS_INVALID, {
        profileId, versionId, field: 'parameters',
      }) };
    }
    if (raw.length > POLICY_PROFILE_LIMITS.maxParameters) {
      return { failure: failure(POLICY_PROFILE_REASONS.PARAMETER_LIMIT, {
        profileId, versionId, field: 'parameters',
      }) };
    }
    for (let index = 0; index < raw.length; index++) {
      const entry = raw[index];
      const field = `parameters[${index}]`;
      const keys = inspectPlainRecord(entry);
      if (!keys) {
        return { failure: failure(POLICY_PROFILE_REASONS.PARAMETERS_INVALID, {
          profileId, versionId, field,
        }) };
      }
      for (const key of keys) {
        if (!['key', 'value', 'unit'].includes(key)) {
          return { failure: failure(POLICY_PROFILE_REASONS.PARAMETERS_INVALID, {
            profileId, versionId, field: `${field}.${key}`,
          }) };
        }
      }
      if (!Object.prototype.hasOwnProperty.call(entry, 'key')
        || !Object.prototype.hasOwnProperty.call(entry, 'value')) {
        return { failure: failure(POLICY_PROFILE_REASONS.PARAMETERS_INVALID, {
          profileId, versionId, field,
        }) };
      }
      const unitProvided = Object.prototype.hasOwnProperty.call(entry, 'unit');
      const error = addEntry(entry.key, entry.value, unitProvided, entry.unit, field);
      if (error) return { failure: error };
    }
  } else {
    const keys = inspectPlainRecord(raw);
    if (!keys) {
      return { failure: failure(POLICY_PROFILE_REASONS.PARAMETERS_INVALID, {
        profileId, versionId, field: 'parameters',
      }) };
    }
    if (keys.length > POLICY_PROFILE_LIMITS.maxParameters) {
      return { failure: failure(POLICY_PROFILE_REASONS.PARAMETER_LIMIT, {
        profileId, versionId, field: 'parameters',
      }) };
    }
    for (const key of keys) {
      const error = addEntry(key, raw[key], false, undefined, `parameters.${key}`);
      if (error) return { failure: error };
    }
  }

  if (Object.keys(parameters).length === 0) {
    return { failure: failure(POLICY_PROFILE_REASONS.PARAMETERS_INVALID, {
      profileId, versionId, field: 'parameters',
    }) };
  }
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(parameters, key)) {
      return { failure: failure(POLICY_PROFILE_REASONS.MISSING_PARAMETER, {
        profileId, versionId, key, field: `parameters.${key}`,
      }) };
    }
  }
  return { parameters };
}

/**
 * Compile and validate a profile version for a policy consumer.
 */
export function compilePolicyProfile(profile, options = {}) {
  const opts = validateOptions(options);
  if (profile === undefined || profile === null) {
    return failure(POLICY_PROFILE_REASONS.PROFILE_MISSING, { field: 'profile' });
  }
  const topKeys = inspectPlainRecord(profile);
  if (!topKeys) {
    return failure(POLICY_PROFILE_REASONS.PROFILE_INVALID, { field: 'profile' });
  }

  const versionIdRaw = profile.versionId;
  if (versionIdRaw === undefined || versionIdRaw === null) {
    return failure(POLICY_PROFILE_REASONS.PROFILE_VERSION_MISSING, { field: 'versionId' });
  }
  if (!isBoundedString(versionIdRaw, POLICY_PROFILE_LIMITS.maxVersionLength)) {
    return failure(POLICY_PROFILE_REASONS.PROFILE_VERSION_MISSING, { field: 'versionId' });
  }
  const versionId = versionIdRaw;
  let profileId = null;
  if (Object.prototype.hasOwnProperty.call(profile, 'profileId')
    && profile.profileId !== undefined
    && profile.profileId !== null) {
    if (!isBoundedString(profile.profileId, POLICY_PROFILE_LIMITS.maxIdLength)) {
      return failure(POLICY_PROFILE_REASONS.PROFILE_INVALID, {
        profileId: null, versionId, field: 'profileId',
      });
    }
    profileId = profile.profileId;
  }

  if (opts.expectedVersionId !== null && versionId !== opts.expectedVersionId) {
    return failure(POLICY_PROFILE_REASONS.PROFILE_VERSION_MISMATCH, {
      profileId, versionId, field: 'versionId',
    });
  }
  if (opts.expectedProfileId !== null && profileId !== opts.expectedProfileId) {
    return failure(POLICY_PROFILE_REASONS.PROFILE_ID_MISMATCH, {
      profileId, versionId, field: 'profileId',
    });
  }

  if (Object.prototype.hasOwnProperty.call(profile, 'schemaVersion')
    && profile.schemaVersion !== undefined
    && profile.schemaVersion !== PARAMETER_SCHEMA_VERSION) {
    return failure(POLICY_PROFILE_REASONS.SCHEMA_VERSION_UNSUPPORTED, {
      profileId, versionId, field: 'schemaVersion',
    });
  }
  if (Object.prototype.hasOwnProperty.call(profile, 'catalogVersion')
    && profile.catalogVersion !== undefined
    && profile.catalogVersion !== PARAMETER_CATALOG_VERSION) {
    return failure(POLICY_PROFILE_REASONS.CATALOG_VERSION_UNSUPPORTED, {
      profileId, versionId, field: 'catalogVersion',
    });
  }
  if (Object.prototype.hasOwnProperty.call(profile, 'units')
    && profile.units !== undefined
    && profile.units !== PARAMETER_UNITS) {
    return failure(POLICY_PROFILE_REASONS.UNITS_UNSUPPORTED, {
      profileId, versionId, field: 'units',
    });
  }

  if (opts.verifyChecksum
    && Object.prototype.hasOwnProperty.call(profile, 'checksum')
    && profile.checksum !== undefined
    && profile.checksum !== null) {
    let check;
    try {
      check = verifyProfileVersionChecksum(profile);
    } catch {
      return failure(POLICY_PROFILE_REASONS.PROFILE_INVALID, {
        profileId, versionId, field: 'checksum',
      });
    }
    if (!check.ok) {
      return failure(POLICY_PROFILE_REASONS.PROFILE_CHECKSUM_MISMATCH, {
        profileId, versionId, field: 'checksum',
      });
    }
  }

  const evidenceError = validateEvidenceBounds(profile, profileId, versionId);
  if (evidenceError) return evidenceError;

  const parameterResult = validateParameters(profile, opts.requiredKeys, profileId, versionId);
  if (parameterResult.failure) return parameterResult.failure;
  const parameters = parameterResult.parameters;
  const values = {};
  for (const key of opts.requiredKeys) values[key] = parameters[key];

  return deepFreeze({
    ok: true,
    status: 'OK',
    reason: POLICY_PROFILE_REASONS.OK,
    profileId,
    versionId,
    parameters,
    values,
    keys: opts.requiredKeys,
    field: null,
    key: null,
    errors: [],
  });
}

/**
 * Read the required keys from a profile version with fail-closed mapping.
 */
export function readRequiredProfileParameters(profile, requiredKeys, options = {}) {
  if (!isPlainObject(options)) throw new TypeError('readRequiredProfileParameters options: expected a plain object');
  const allowed = ['profileVersionId', 'profileId', 'verifyChecksum'];
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) throw new TypeError(`readRequiredProfileParameters options: unknown field "${key}"`);
  }
  const compileOptions = { requiredKeys };
  if (options.profileVersionId !== undefined) compileOptions.expectedVersionId = options.profileVersionId;
  if (options.profileId !== undefined) compileOptions.expectedProfileId = options.profileId;
  if (options.verifyChecksum !== undefined) compileOptions.verifyChecksum = options.verifyChecksum;
  const compiled = compilePolicyProfile(profile, compileOptions);
  if (compiled.ok) {
    return deepFreeze({
      ok: true,
      status: 'OK',
      reason: null,
      profileReason: null,
      profileId: compiled.profileId,
      versionId: compiled.versionId,
      parameters: compiled.values,
      field: null,
      key: null,
    });
  }
  return deepFreeze({
    ok: false,
    status: 'INVALID',
    reason: compiled.reason === POLICY_PROFILE_REASONS.PROFILE_VERSION_MISMATCH
      ? POLICY_PROFILE_REASONS.PROFILE_VERSION_MISMATCH
      : POLICY_PROFILE_REASONS.PROFILE_INVALID,
    profileReason: compiled.reason,
    profileId: compiled.profileId,
    versionId: compiled.versionId,
    parameters: null,
    field: compiled.field,
    key: compiled.key,
  });
}
