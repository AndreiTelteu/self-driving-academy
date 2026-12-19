/**
 * Versioned player settings and control preferences (PBI 345).
 *
 * Owns the persisted settings document from Docs/PERSISTENCE.md §2/§6.1:
 * key remaps for the remappable mode actions, camera mode, units, quality,
 * weather and audio/mute under a monotonic `ControlPreferences.version`.
 * Missing repository rows resolve to documented defaults with
 * `settingsSource: 'DEFAULTS'`; invalid or unavailable storage fails closed to
 * defaults with an explicit source/reason. Reset and every mutation change the
 * version only when values really differ, and the service writes only real
 * changes to the repository `settings` store (`playerId` key). Storage failures
 * keep the in-memory setting and report `applied not saved`; there is no
 * localStorage/memory fallback pretending durability.
 *
 * Invariants: pure ES module; deterministic domain logic uses no DOM, timers,
 * wall clock, renderer, network or randomness. Bindings reuse the PBI 290
 * validator so base keys (`M`, `L`, `G`, driving/menu keys) stay reserved and
 * duplicate/conflicting bindings are refused. `src/main.js` alone constructs
 * the service and repository; nothing runs on import.
 *
 * Contract:
 *   createSettings({ playerId? }) -> pure controller
 *   createSettingsService({ playerId?, repository? }) -> service
 *     service.init(), remap(action, key), setPreference(key, value),
 *     cyclePreference(key), reset(), restoreSnapshot(snapshot, { playerId? }),
 *     read(), snapshot(), status(), resolveAction(code), evaluateKey(input),
 *     subscribe(fn), dispose()
 *   Pure helpers:
 *     loadSettingsFromRow(row, { playerId? }), validateSettingsRow(row),
 *     validateControlPreferences(prefs), validateSettingsDocument(body),
 *     validateSettingsSnapshot(snapshot, { playerId? }),
 *     restoreSettingsSnapshot(target, snapshot, { playerId? }),
 *     resolveSettingsAction(settings, code), evaluateSettingsKey(settings, input),
 *     nextPreferenceValue(key, value), preferenceValueLabel(key, value),
 *     keyLabelForCode(code)
 */

import {
  BASE_RESERVED_KEYS,
  MODE_ACTIONS,
  PROPOSED_MODE_BINDINGS,
  evaluateModeKey,
  resolveModeAction,
  validateModeBindings,
} from '../sim/modes.js';

export const SETTINGS_VERSION = '345-settings-v1';
export const SETTINGS_SCHEMA_VERSION = 1;
export const CONTROL_PREFERENCES_SCHEMA_VERSION = 1;
export const SETTINGS_STORE = 'settings';
export const SETTINGS_PLAYER_ID = 'player:local';
export const SETTINGS_HOTKEY = 'KeyO';
export const SETTINGS_TICK_HZ = 120;

export const SETTINGS_LIMITS = Object.freeze({
  idCodeUnits: 256,
  keyCodeUnits: 64,
  maxBindings: MODE_ACTIONS.length,
  maxPreferences: 5,
  maxVersion: Number.MAX_SAFE_INTEGER,
});

/** Explicit settings sources presented by `read()` and load outcomes. */
export const SETTINGS_SOURCES = Object.freeze({
  DEFAULTS: 'DEFAULTS',
  REPOSITORY: 'REPOSITORY',
  DEFAULTS_INVALID: 'DEFAULTS_INVALID',
  DEFAULTS_UNAVAILABLE: 'DEFAULTS_UNAVAILABLE',
});

/** Closed domain/remap/storage reason vocabulary used by settings outcomes. */
export const SETTINGS_REASONS = Object.freeze({
  OK: 'OK',
  CHANGED: 'CHANGED',
  UNCHANGED: 'UNCHANGED',
  LOADED: 'LOADED',
  DEFAULTS: 'DEFAULTS',
  REFUSED: 'REFUSED',
  DISPOSED: 'DISPOSED',
  INVALID_SETTINGS: 'INVALID_SETTINGS',
  INVALID_ROW: 'INVALID_ROW',
  ROW_KEY_MISMATCH: 'ROW_KEY_MISMATCH',
  INVALID_VERSION: 'INVALID_VERSION',
  INVALID_PREFERENCES: 'INVALID_PREFERENCES',
  INVALID_BINDINGS: 'INVALID_BINDINGS',
  INVALID_BINDING: 'INVALID_BINDING',
  UNKNOWN_ACTION: 'UNKNOWN_ACTION',
  UNKNOWN_PREFERENCE: 'UNKNOWN_PREFERENCE',
  INVALID_PREFERENCE_VALUE: 'INVALID_PREFERENCE_VALUE',
  INVALID_KEY_CODE: 'INVALID_KEY_CODE',
  RESERVED_KEY_COLLISION: 'RESERVED_KEY_COLLISION',
  DUPLICATE_BINDING: 'DUPLICATE_BINDING',
  MODIFIER_KEY_FORBIDDEN: 'MODIFIER_KEY_FORBIDDEN',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_FIELD: 'INVALID_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  STORAGE_UNAVAILABLE: 'STORAGE_UNAVAILABLE',
  OPEN_FAILED: 'OPEN_FAILED',
  LOAD_FAILED: 'LOAD_FAILED',
  WRITER_REQUIRED: 'WRITER_REQUIRED',
  NOT_SAVED: 'NOT_SAVED',
  SAVED: 'SAVED',
  NOT_READY: 'NOT_READY',
  STALE_VERSION: 'STALE_VERSION',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
});

export const SETTINGS_STORAGE_STATES = Object.freeze({
  UNOPENED: 'UNOPENED',
  OPENING: 'OPENING',
  READY: 'READY',
  UNAVAILABLE: 'UNAVAILABLE',
  FAILED: 'FAILED',
});

export const SETTINGS_ACTION_LABELS = Object.freeze({
  TAKE_MANUAL: 'Take manual control',
  REQUEST_LEARNING: 'Request learning',
  RETURN_TO_AUTO: 'Return to auto',
  LEAVE_LEARNING: 'Leave learning',
});

export const CAMERA_MODE_OPTIONS = Object.freeze([
  'Chase',
  'Low chase',
  'Bonnet',
  'Cockpit',
  'Wide',
  'Driver cam',
]);

export const QUALITY_OPTIONS = Object.freeze([
  'Adaptive',
  'High',
  'Ultra',
  'Performance',
]);

export const WEATHER_OPTIONS = Object.freeze([
  'Dynamic',
  'Clear',
  'Drizzle',
  'Storm',
]);

export const UNIT_OPTIONS = Object.freeze(['metric']);
export const UNIT_OPTION_LABELS = Object.freeze(['Metric (km/h, SI)']);

/**
 * Documented preference schema. Base is SI/metric throughout the repository;
 * V1 therefore supports only the explicit `metric` unit value rather than
 * faking an imperial conversion.
 */
export const SETTINGS_PREFERENCE_SPECS = Object.freeze([
  Object.freeze({
    key: 'cameraMode',
    label: 'Camera mode',
    kind: 'enum',
    values: Object.freeze(CAMERA_MODE_OPTIONS.map((_, index) => index)),
    optionLabels: CAMERA_MODE_OPTIONS,
    defaultValue: 0,
  }),
  Object.freeze({
    key: 'units',
    label: 'Units',
    kind: 'enum',
    values: UNIT_OPTIONS,
    optionLabels: UNIT_OPTION_LABELS,
    defaultValue: 'metric',
  }),
  Object.freeze({
    key: 'quality',
    label: 'Graphics quality',
    kind: 'enum',
    values: Object.freeze(QUALITY_OPTIONS.map((_, index) => index)),
    optionLabels: QUALITY_OPTIONS,
    defaultValue: 0,
  }),
  Object.freeze({
    key: 'weather',
    label: 'Weather',
    kind: 'enum',
    values: Object.freeze(WEATHER_OPTIONS.map((_, index) => index)),
    optionLabels: WEATHER_OPTIONS,
    defaultValue: 0,
  }),
  Object.freeze({
    key: 'muted',
    label: 'Audio',
    kind: 'boolean',
    values: Object.freeze([false, true]),
    optionLabels: Object.freeze(['On', 'Muted']),
    defaultValue: false,
  }),
]);

const SPEC_BY_KEY = new Map(SETTINGS_PREFERENCE_SPECS.map((spec) => [spec.key, spec]));

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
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

function freezeOutcome(value) {
  return deepFreeze(value);
}

function inspectPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return Object.freeze({ ok: false, code: SETTINGS_REASONS.NON_PLAIN_OBJECT, field: null });
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return Object.freeze({ ok: false, code: SETTINGS_REASONS.NON_PLAIN_OBJECT, field: null });
  }
  if (proto !== Object.prototype && proto !== null) {
    return Object.freeze({ ok: false, code: SETTINGS_REASONS.NON_PLAIN_OBJECT, field: null });
  }
  let symbols;
  try {
    symbols = Object.getOwnPropertySymbols(value);
  } catch {
    return Object.freeze({ ok: false, code: SETTINGS_REASONS.INVALID_SETTINGS, field: null });
  }
  if (symbols.length > 0) {
    return Object.freeze({ ok: false, code: SETTINGS_REASONS.SYMBOL_FIELD, field: null });
  }
  let names;
  try {
    names = Object.getOwnPropertyNames(value);
  } catch {
    return Object.freeze({ ok: false, code: SETTINGS_REASONS.INVALID_SETTINGS, field: null });
  }
  const descriptors = new Map();
  for (const name of names) {
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return Object.freeze({ ok: false, code: SETTINGS_REASONS.INVALID_SETTINGS, field: name });
    }
    if (!desc || desc.get || desc.set) {
      return Object.freeze({ ok: false, code: SETTINGS_REASONS.ACCESSOR_FIELD, field: name });
    }
    if (!desc.enumerable) {
      return Object.freeze({ ok: false, code: SETTINGS_REASONS.NON_ENUMERABLE_FIELD, field: name });
    }
    descriptors.set(name, desc.value);
  }
  return Object.freeze({
    ok: true,
    names: Object.freeze(names),
    has(name) {
      return descriptors.has(name);
    },
    get(name) {
      return descriptors.get(name);
    },
  });
}

function rejectUnknown(inspected, allowed) {
  for (const name of inspected.names) {
    if (!allowed.includes(name)) {
      return freezeOutcome({
        ok: false,
        code: SETTINGS_REASONS.UNKNOWN_FIELD,
        reason: SETTINGS_REASONS.UNKNOWN_FIELD,
        field: name,
      });
    }
  }
  return null;
}

function requireOwn(inspected, names) {
  for (const name of names) {
    if (!inspected.has(name)) {
      return freezeOutcome({
        ok: false,
        code: SETTINGS_REASONS.MISSING_FIELD,
        reason: SETTINGS_REASONS.MISSING_FIELD,
        field: name,
      });
    }
  }
  return null;
}

function canonicalSettingsJSON(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalSettingsJSON(item)).join(',')}]`;
  const keys = Object.keys(value).sort(compareCodeUnits);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalSettingsJSON(value[key])}`).join(',')}}`;
}

function canonicalSettingsCompare(left, right) {
  return canonicalSettingsJSON(left) === canonicalSettingsJSON(right);
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function isBoundedId(value, maxCodeUnits = SETTINGS_LIMITS.idCodeUnits) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxCodeUnits
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function normalizePlayerId(value) {
  if (value === undefined || value === null) return SETTINGS_PLAYER_ID;
  if (!isBoundedId(value)) {
    throw new TypeError(`playerId must be a bounded non-empty identifier (${SETTINGS_REASONS.INVALID_SETTINGS})`);
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Documented defaults and pure helpers                                       */
/* -------------------------------------------------------------------------- */

export const DEFAULT_BINDINGS = deepFreeze({ ...PROPOSED_MODE_BINDINGS });

export const DEFAULT_PREFERENCES = deepFreeze({
  cameraMode: 0,
  units: 'metric',
  quality: 0,
  weather: 0,
  muted: false,
});

export const DEFAULT_CONTROL_PREFERENCES = deepFreeze({
  schemaVersion: CONTROL_PREFERENCES_SCHEMA_VERSION,
  version: 1,
  bindings: { ...DEFAULT_BINDINGS },
  preferences: { ...DEFAULT_PREFERENCES },
});

export const SETTINGS_DEFAULTS = deepFreeze({
  schemaVersion: SETTINGS_SCHEMA_VERSION,
  controlPreferences: {
    schemaVersion: DEFAULT_CONTROL_PREFERENCES.schemaVersion,
    version: DEFAULT_CONTROL_PREFERENCES.version,
    bindings: { ...DEFAULT_CONTROL_PREFERENCES.bindings },
    preferences: { ...DEFAULT_CONTROL_PREFERENCES.preferences },
  },
});

/** Base keys plus the settings hotkey itself; mode actions never claim them. */
export const SETTINGS_RESERVED_KEYS = Object.freeze([
  ...new Set([...BASE_RESERVED_KEYS, SETTINGS_HOTKEY]),
].sort(compareCodeUnits));

function defaultControlPreferences() {
  return deepFreeze({
    schemaVersion: CONTROL_PREFERENCES_SCHEMA_VERSION,
    version: 1,
    bindings: { ...DEFAULT_BINDINGS },
    preferences: { ...DEFAULT_PREFERENCES },
  });
}

function valueAllowedBySpec(spec, value) {
  if (spec.kind === 'boolean') {
    if (typeof value !== 'boolean') return false;
  } else if (spec.kind === 'enum') {
    if (spec.values.length > 0 && typeof spec.values[0] === 'number') {
      if (!Number.isSafeInteger(value)) return false;
    } else if (typeof value !== typeof spec.values[0]) {
      return false;
    }
  }
  return spec.values.some((allowed) => Object.is(allowed, value));
}

function bindingsEqual(a, b) {
  for (const action of MODE_ACTIONS) {
    if (a[action] !== b[action]) return false;
  }
  return true;
}

function preferencesEqual(a, b) {
  for (const spec of SETTINGS_PREFERENCE_SPECS) {
    if (!Object.is(a[spec.key], b[spec.key])) return false;
  }
  return true;
}

function orderedPreferences(values) {
  const out = {};
  for (const spec of SETTINGS_PREFERENCE_SPECS) out[spec.key] = values[spec.key];
  return deepFreeze(out);
}

function orderedBindings(values) {
  const out = {};
  for (const action of MODE_ACTIONS) out[action] = values[action];
  return deepFreeze(out);
}

function makeControlPreferences(version, bindings, preferences) {
  return deepFreeze({
    schemaVersion: CONTROL_PREFERENCES_SCHEMA_VERSION,
    version,
    bindings: orderedBindings(bindings),
    preferences: orderedPreferences(preferences),
  });
}

/** Human-readable key label for a `KeyboardEvent.code` (no DOM needed). */
export function keyLabelForCode(code) {
  if (typeof code !== 'string' || code.length === 0) return 'Unbound';
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (code.startsWith('Numpad') && code.length > 6) return `Num ${code.slice(6)}`;
  const arrows = { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' };
  if (arrows[code]) return arrows[code];
  const aliases = {
    Space: 'Space',
    Enter: 'Enter',
    Escape: 'Esc',
    Tab: 'Tab',
    Backspace: 'Backspace',
    Backquote: '`',
    Minus: '-',
    Equal: '=',
    BracketLeft: '[',
    BracketRight: ']',
    Backslash: '\\',
    Semicolon: ';',
    Quote: "'",
    Comma: ',',
    Period: '.',
    Slash: '/',
  };
  return aliases[code] || code;
}

/** Label for a documented preference value. */
export function preferenceValueLabel(key, value) {
  const spec = SPEC_BY_KEY.get(key);
  if (!spec) return String(value);
  const index = spec.values.findIndex((allowed) => Object.is(allowed, value));
  return index === -1 ? String(value) : spec.optionLabels[index];
}

/** Deterministic next value for cycling a preference (unchanged if single). */
export function nextPreferenceValue(key, value) {
  const spec = SPEC_BY_KEY.get(key);
  if (!spec) return null;
  if (spec.values.length <= 1) return value;
  if (spec.kind === 'boolean') return !value;
  const index = spec.values.findIndex((allowed) => Object.is(allowed, value));
  if (index === -1) return spec.values[0];
  return spec.values[(index + 1) % spec.values.length];
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

/** Validate and normalize a `ControlPreferences` document. */
export function validateControlPreferences(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    const failure = {
      ok: false,
      code: SETTINGS_REASONS.INVALID_SETTINGS,
      reason: inspected.code,
      field: inspected.field ?? null,
    };
    return freezeOutcome(failure);
  }
  const allowed = ['schemaVersion', 'version', 'bindings', 'preferences'];
  for (const name of inspected.names) {
    if (!allowed.includes(name)) {
      return freezeOutcome({
        ok: false,
        code: SETTINGS_REASONS.INVALID_SETTINGS,
        reason: SETTINGS_REASONS.UNKNOWN_FIELD,
        field: name,
      });
    }
  }
  const missing = requireOwn(inspected, allowed);
  if (missing) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_SETTINGS,
      reason: missing.reason,
      field: missing.field,
    });
  }
  const schemaVersion = inspected.get('schemaVersion');
  if (schemaVersion !== CONTROL_PREFERENCES_SCHEMA_VERSION) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_SETTINGS,
      reason: SETTINGS_REASONS.INVALID_VERSION,
      field: 'schemaVersion',
    });
  }
  const version = inspected.get('version');
  if (!Number.isSafeInteger(version) || version < 1 || version > SETTINGS_LIMITS.maxVersion) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_VERSION,
      reason: SETTINGS_REASONS.INVALID_VERSION,
      field: 'version',
    });
  }
  const checkedBindings = validateModeBindings(inspected.get('bindings'), {
    reservedKeys: SETTINGS_RESERVED_KEYS,
    requireAll: true,
  });
  if (!checkedBindings.ok) {
    return freezeOutcome({
      ok: false,
      code: checkedBindings.reason || SETTINGS_REASONS.INVALID_BINDINGS,
      reason: checkedBindings.reason || SETTINGS_REASONS.INVALID_BINDINGS,
      field: checkedBindings.field ?? 'bindings',
      action: checkedBindings.action ?? null,
      key: checkedBindings.key ?? null,
      conflictAction: checkedBindings.conflictAction ?? null,
    });
  }
  const prefsInspected = inspectPlainRecord(inspected.get('preferences'));
  if (!prefsInspected.ok) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_PREFERENCES,
      reason: prefsInspected.code,
      field: 'preferences',
    });
  }
  if (prefsInspected.names.length !== SETTINGS_PREFERENCE_SPECS.length) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_PREFERENCES,
      reason: SETTINGS_REASONS.INVALID_PREFERENCES,
      field: 'preferences',
    });
  }
  const values = {};
  for (const spec of SETTINGS_PREFERENCE_SPECS) {
    if (!prefsInspected.has(spec.key)) {
      return freezeOutcome({
        ok: false,
        code: SETTINGS_REASONS.INVALID_PREFERENCES,
        reason: SETTINGS_REASONS.MISSING_FIELD,
        field: `preferences.${spec.key}`,
      });
    }
    const value = prefsInspected.get(spec.key);
    if (!valueAllowedBySpec(spec, value)) {
      return freezeOutcome({
        ok: false,
        code: SETTINGS_REASONS.INVALID_PREFERENCE_VALUE,
        reason: SETTINGS_REASONS.INVALID_PREFERENCE_VALUE,
        field: `preferences.${spec.key}`,
      });
    }
    values[spec.key] = value;
  }
  const controlPreferences = makeControlPreferences(
    version,
    checkedBindings.bindings,
    values,
  );
  return freezeOutcome({ ok: true, code: SETTINGS_REASONS.OK, controlPreferences });
}

/** Validate the stored `row.body` settings document. */
export function validateSettingsDocument(body) {
  const inspected = inspectPlainRecord(body);
  if (!inspected.ok) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_ROW,
      reason: inspected.code,
      field: 'body',
    });
  }
  for (const name of inspected.names) {
    if (name !== 'settingsVersion' && name !== 'controlPreferences') {
      return freezeOutcome({
        ok: false,
        code: SETTINGS_REASONS.INVALID_ROW,
        reason: SETTINGS_REASONS.UNKNOWN_FIELD,
        field: `body.${name}`,
      });
    }
  }
  if (!inspected.has('settingsVersion') || !inspected.has('controlPreferences')) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_ROW,
      reason: SETTINGS_REASONS.MISSING_FIELD,
      field: inspected.has('settingsVersion') ? 'body.controlPreferences' : 'body.settingsVersion',
    });
  }
  if (inspected.get('settingsVersion') !== SETTINGS_SCHEMA_VERSION) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_ROW,
      reason: SETTINGS_REASONS.INVALID_VERSION,
      field: 'body.settingsVersion',
    });
  }
  const checked = validateControlPreferences(inspected.get('controlPreferences'));
  if (!checked.ok) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_ROW,
      reason: checked.code || checked.reason,
      field: checked.field ? `body.controlPreferences.${checked.field}` : 'body.controlPreferences',
      detail: checked.reason || checked.code,
    });
  }
  return freezeOutcome({ ok: true, code: SETTINGS_REASONS.OK, controlPreferences: checked.controlPreferences });
}

/** Validate a repository `settings` row `{ playerId, body }`. */
export function validateSettingsRow(row, options = {}) {
  let playerId = SETTINGS_PLAYER_ID;
  if (options !== undefined && options !== null) {
    if (typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('validateSettingsRow options must be an object');
    }
    playerId = normalizePlayerId(options.playerId);
  }
  const inspected = inspectPlainRecord(row);
  if (!inspected.ok) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_ROW,
      reason: inspected.code,
      field: null,
    });
  }
  for (const name of inspected.names) {
    if (name !== 'playerId' && name !== 'body') {
      return freezeOutcome({
        ok: false,
        code: SETTINGS_REASONS.INVALID_ROW,
        reason: SETTINGS_REASONS.UNKNOWN_FIELD,
        field: name,
      });
    }
  }
  if (!inspected.has('playerId') || !inspected.has('body')) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_ROW,
      reason: SETTINGS_REASONS.MISSING_FIELD,
      field: inspected.has('playerId') ? 'body' : 'playerId',
    });
  }
  const rowPlayerId = inspected.get('playerId');
  if (!isBoundedId(rowPlayerId)) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_ROW,
      reason: SETTINGS_REASONS.INVALID_ROW,
      field: 'playerId',
    });
  }
  if (rowPlayerId !== playerId) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.ROW_KEY_MISMATCH,
      reason: SETTINGS_REASONS.ROW_KEY_MISMATCH,
      field: 'playerId',
    });
  }
  const checkedBody = validateSettingsDocument(inspected.get('body'));
  if (!checkedBody.ok) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_ROW,
      reason: checkedBody.reason || checkedBody.code,
      field: checkedBody.field || 'body',
      detail: checkedBody.detail || null,
    });
  }
  return freezeOutcome({
    ok: true,
    code: SETTINGS_REASONS.LOADED,
    playerId,
    controlPreferences: checkedBody.controlPreferences,
  });
}

/**
 * Resolve a repository row to settings state. Missing rows (`undefined`/`null`)
 * load documented defaults with `settingsSource: 'DEFAULTS'`; an invalid row
 * fails closed to defaults with `DEFAULTS_INVALID` and its reason.
 */
export function loadSettingsFromRow(row, options = {}) {
  let playerId = SETTINGS_PLAYER_ID;
  if (options !== undefined && options !== null) {
    if (typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('loadSettingsFromRow options must be an object');
    }
    playerId = normalizePlayerId(options.playerId);
  }
  if (row === undefined || row === null) {
    return freezeOutcome({
      ok: true,
      code: SETTINGS_REASONS.DEFAULTS,
      loadedFromRow: false,
      playerId,
      settingsSource: SETTINGS_SOURCES.DEFAULTS,
      settingsSourceReason: null,
      controlPreferences: defaultControlPreferences(),
    });
  }
  const checked = validateSettingsRow(row, { playerId });
  if (!checked.ok) {
    return freezeOutcome({
      ok: false,
      code: checked.code,
      reason: checked.reason || checked.code,
      loadedFromRow: false,
      playerId,
      settingsSource: SETTINGS_SOURCES.DEFAULTS_INVALID,
      settingsSourceReason: checked.code,
      controlPreferences: defaultControlPreferences(),
    });
  }
  return freezeOutcome({
    ok: true,
    code: SETTINGS_REASONS.LOADED,
    loadedFromRow: true,
    playerId,
    settingsSource: SETTINGS_SOURCES.REPOSITORY,
    settingsSourceReason: null,
    controlPreferences: checked.controlPreferences,
  });
}

/**
 * Validate a settings snapshot captured for a coherent checkpoint. The real
 * `ControlPreferences` validator owns the document rules; snapshots must keep
 * the player identity and monotonic version explicit.
 */
export function validateSettingsSnapshot(snapshotInput, options = {}) {
  if (options !== undefined && options !== null && (typeof options !== 'object' || Array.isArray(options))) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_OPTIONS,
      reason: SETTINGS_REASONS.INVALID_OPTIONS,
      field: 'options',
    });
  }
  const expectedPlayerId = options && options.playerId !== undefined
    ? normalizePlayerId(options.playerId)
    : null;
  const inspected = inspectPlainRecord(snapshotInput);
  if (!inspected.ok) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_SETTINGS,
      reason: inspected.code,
      field: inspected.field ?? 'snapshot',
    });
  }
  const allowed = [
    'modelVersion', 'schemaVersion', 'playerId', 'version',
    'settingsSource', 'settingsSourceReason', 'controlPreferences',
  ];
  for (const name of inspected.names) {
    if (!allowed.includes(name)) {
      return freezeOutcome({
        ok: false,
        code: SETTINGS_REASONS.INVALID_SETTINGS,
        reason: SETTINGS_REASONS.UNKNOWN_FIELD,
        field: name,
      });
    }
  }
  if (!inspected.has('playerId') || !inspected.has('controlPreferences')) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_SETTINGS,
      reason: SETTINGS_REASONS.MISSING_FIELD,
      field: inspected.has('playerId') ? 'controlPreferences' : 'playerId',
    });
  }
  const snapshotPlayerId = inspected.get('playerId');
  if (!isBoundedId(snapshotPlayerId)) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_SETTINGS,
      reason: SETTINGS_REASONS.INVALID_VERSION,
      field: 'playerId',
    });
  }
  if (expectedPlayerId !== null && snapshotPlayerId !== expectedPlayerId) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.ROW_KEY_MISMATCH,
      reason: SETTINGS_REASONS.ROW_KEY_MISMATCH,
      field: 'playerId',
    });
  }
  if (inspected.has('modelVersion') && inspected.get('modelVersion') !== SETTINGS_VERSION) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_VERSION,
      reason: SETTINGS_REASONS.INVALID_VERSION,
      field: 'modelVersion',
    });
  }
  if (inspected.has('schemaVersion') && inspected.get('schemaVersion') !== SETTINGS_SCHEMA_VERSION) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_VERSION,
      reason: SETTINGS_REASONS.INVALID_VERSION,
      field: 'schemaVersion',
    });
  }
  const checked = validateControlPreferences(inspected.get('controlPreferences'));
  if (!checked.ok) {
    return freezeOutcome({
      ok: false,
      code: checked.code || SETTINGS_REASONS.INVALID_SETTINGS,
      reason: checked.reason || checked.code || SETTINGS_REASONS.INVALID_SETTINGS,
      field: checked.field ? `controlPreferences.${checked.field}` : 'controlPreferences',
    });
  }
  if (inspected.has('version') && inspected.get('version') !== checked.controlPreferences.version) {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_VERSION,
      reason: SETTINGS_REASONS.INVALID_VERSION,
      field: 'version',
    });
  }
  let settingsSource = SETTINGS_SOURCES.REPOSITORY;
  if (inspected.has('settingsSource')) {
    const source = inspected.get('settingsSource');
    if (typeof source !== 'string'
      || !Object.prototype.hasOwnProperty.call(SETTINGS_SOURCES, source)) {
      return freezeOutcome({
        ok: false,
        code: SETTINGS_REASONS.INVALID_SETTINGS,
        reason: SETTINGS_REASONS.UNKNOWN_FIELD,
        field: 'settingsSource',
      });
    }
    settingsSource = source;
  }
  let settingsSourceReason = null;
  if (inspected.has('settingsSourceReason') && inspected.get('settingsSourceReason') !== null) {
    const reason = inspected.get('settingsSourceReason');
    if (typeof reason !== 'string' || reason.length === 0 || reason.length > 256) {
      return freezeOutcome({
        ok: false,
        code: SETTINGS_REASONS.INVALID_SETTINGS,
        reason: SETTINGS_REASONS.UNKNOWN_FIELD,
        field: 'settingsSourceReason',
      });
    }
    settingsSourceReason = reason;
  }
  return freezeOutcome({
    ok: true,
    code: SETTINGS_REASONS.LOADED,
    playerId: snapshotPlayerId,
    version: checked.controlPreferences.version,
    settingsSource,
    settingsSourceReason,
    controlPreferences: checked.controlPreferences,
  });
}

/**
 * Restore a validated settings snapshot into a settings controller or service
 * without writing the repository (restore performs no writes).
 */
export function restoreSettingsSnapshot(target, snapshotInput, options = {}) {
  if (!target || typeof target !== 'object') {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_OPTIONS,
      reason: SETTINGS_REASONS.INVALID_OPTIONS,
      field: 'target',
    });
  }
  const checked = validateSettingsSnapshot(snapshotInput, options);
  if (!checked.ok) return checked;
  if (typeof target.restoreSnapshot === 'function') return target.restoreSnapshot(snapshotInput, options);
  if (typeof target.applyLoad !== 'function') {
    return freezeOutcome({
      ok: false,
      code: SETTINGS_REASONS.INVALID_OPTIONS,
      reason: SETTINGS_REASONS.INVALID_OPTIONS,
      field: 'target',
    });
  }
  return target.applyLoad({
    ok: true,
    code: SETTINGS_REASONS.LOADED,
    loadedFromRow: false,
    settingsSource: checked.settingsSource,
    settingsSourceReason: checked.settingsSourceReason,
    controlPreferences: checked.controlPreferences,
  });
}

/* -------------------------------------------------------------------------- */
/* Pure key/action resolution built on the PBI 290 binding contract           */
/* -------------------------------------------------------------------------- */

function extractBindings(settingsOrPreferences) {
  if (settingsOrPreferences === null || typeof settingsOrPreferences !== 'object') return null;
  let raw = null;
  if (settingsOrPreferences.controlPreferences && typeof settingsOrPreferences.controlPreferences === 'object') {
    raw = settingsOrPreferences.controlPreferences.bindings;
  } else if (settingsOrPreferences.bindings && typeof settingsOrPreferences.bindings === 'object') {
    raw = settingsOrPreferences.bindings;
  }
  if (!raw || typeof raw !== 'object') return null;
  const checked = validateModeBindings(raw, {
    reservedKeys: SETTINGS_RESERVED_KEYS,
    requireAll: true,
  });
  return checked.ok ? checked.bindings : null;
}

/** Resolve a key code to the remapped abstract mode action, or null. */
export function resolveSettingsAction(settingsOrPreferences, code) {
  const bindings = extractBindings(settingsOrPreferences);
  if (!bindings) return null;
  return resolveModeAction(code, bindings);
}

/**
 * Host key gate using the persisted bindings. Reuses `evaluateModeKey` so
 * paused/dialog/panel/editable/IME/modifier/repeat/remap refusals and the
 * resolved abstract action stay identical to the PBI 290 contract.
 */
export function evaluateSettingsKey(settingsOrPreferences, input) {
  const bindings = extractBindings(settingsOrPreferences);
  if (!bindings) {
    return freezeOutcome({
      ok: false,
      action: null,
      reason: SETTINGS_REASONS.INVALID_SETTINGS,
      field: 'settings',
    });
  }
  const inspected = inspectPlainRecord(input);
  if (!inspected.ok) {
    return freezeOutcome({
      ok: false,
      action: null,
      reason: inspected.code,
      field: inspected.field ?? null,
    });
  }
  if (inspected.has('bindings')) {
    return freezeOutcome({
      ok: false,
      action: null,
      reason: SETTINGS_REASONS.INVALID_OPTIONS,
      field: 'bindings',
    });
  }
  const candidate = {};
  for (const name of inspected.names) candidate[name] = inspected.get(name);
  candidate.bindings = bindings;
  return evaluateModeKey(candidate);
}

/* -------------------------------------------------------------------------- */
/* Pure settings controller                                                   */
/* -------------------------------------------------------------------------- */

function refusalOutcome(code, extras = {}) {
  const reason = extras.reason || code || SETTINGS_REASONS.REFUSED;
  return freezeOutcome({
    ok: false,
    code,
    reason,
    changed: false,
    ...extras,
  });
}

/**
 * Create the pure in-memory settings controller. It starts from documented
 * defaults (`settingsSource: DEFAULTS`) until `applyRow`/`applyLoad` loads a
 * stored document; every real change increments `ControlPreferences.version`
 * by one, and no-op/refused operations never move it.
 */
export function createSettings(options = {}) {
  const inspectedOptions = inspectPlainRecord(options);
  if (!inspectedOptions.ok) {
    throw new TypeError(`createSettings options must be a plain object (${inspectedOptions.code})`);
  }
  for (const name of inspectedOptions.names) {
    if (name !== 'playerId') {
      throw new TypeError(`unknown createSettings option "${name}" (${SETTINGS_REASONS.UNKNOWN_FIELD})`);
    }
  }
  const playerId = normalizePlayerId(
    inspectedOptions.has('playerId') ? inspectedOptions.get('playerId') : undefined,
  );

  let state = {
    controlPreferences: defaultControlPreferences(),
    settingsSource: SETTINGS_SOURCES.DEFAULTS,
    settingsSourceReason: null,
  };

  function snapshot() {
    return deepFreeze({
      modelVersion: SETTINGS_VERSION,
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      playerId,
      version: state.controlPreferences.version,
      settingsSource: state.settingsSource,
      settingsSourceReason: state.settingsSourceReason,
      controlPreferences: state.controlPreferences,
    });
  }

  function applyLoad(loaded) {
    const source = loaded && Object.prototype.hasOwnProperty.call(SETTINGS_SOURCES, loaded.settingsSource)
      ? loaded.settingsSource
      : SETTINGS_SOURCES.DEFAULTS;
    const cp = loaded && loaded.controlPreferences
      ? loaded.controlPreferences
      : defaultControlPreferences();
    state = {
      controlPreferences: cp,
      settingsSource: source,
      settingsSourceReason: loaded ? (loaded.settingsSourceReason ?? null) : null,
    };
    return freezeOutcome({
      ok: !loaded || loaded.ok !== false,
      code: loaded && loaded.code ? loaded.code : SETTINGS_REASONS.LOADED,
      reason: loaded && loaded.reason ? loaded.reason : null,
      loaded: true,
      loadedFromRow: Boolean(loaded && loaded.loadedFromRow),
      version: cp.version,
      playerId,
      settingsSource: state.settingsSource,
      settingsSourceReason: state.settingsSourceReason,
      controlPreferences: cp,
    });
  }

  function applyRow(row) {
    return applyLoad(loadSettingsFromRow(row, { playerId }));
  }

  function remap(action, keyCode) {
    if (typeof action !== 'string' || !MODE_ACTIONS.includes(action)) {
      return refusalOutcome(SETTINGS_REASONS.UNKNOWN_ACTION, {
        action: typeof action === 'string' ? action : null,
        keyCode: typeof keyCode === 'string' || keyCode === null ? keyCode : null,
        version: state.controlPreferences.version,
        controlPreferences: state.controlPreferences,
        settingsSource: state.settingsSource,
      });
    }
    if (keyCode !== null && (typeof keyCode !== 'string' || keyCode.length === 0)) {
      return refusalOutcome(SETTINGS_REASONS.INVALID_KEY_CODE, {
        action,
        keyCode: null,
        version: state.controlPreferences.version,
        controlPreferences: state.controlPreferences,
        settingsSource: state.settingsSource,
      });
    }
    const current = state.controlPreferences;
    if (current.bindings[action] === keyCode) {
      return freezeOutcome({
        ok: true,
        code: SETTINGS_REASONS.UNCHANGED,
        reason: null,
        changed: false,
        version: current.version,
        action,
        keyCode,
        controlPreferences: current,
        settingsSource: state.settingsSource,
      });
    }
    const candidate = {};
    for (const name of MODE_ACTIONS) {
      candidate[name] = name === action ? keyCode : current.bindings[name];
    }
    const checked = validateModeBindings(candidate, {
      reservedKeys: SETTINGS_RESERVED_KEYS,
      requireAll: true,
    });
    if (!checked.ok) {
      let conflictAction = checked.conflictAction ?? null;
      if (checked.reason === SETTINGS_REASONS.DUPLICATE_BINDING && keyCode !== null) {
        const owner = MODE_ACTIONS.find((name) => name !== action && current.bindings[name] === keyCode);
        if (owner) conflictAction = owner;
      }
      return refusalOutcome(checked.reason || SETTINGS_REASONS.INVALID_BINDINGS, {
        action,
        keyCode,
        field: checked.field ?? null,
        conflictAction,
        version: current.version,
        controlPreferences: current,
        settingsSource: state.settingsSource,
      });
    }
    const next = makeControlPreferences(
      current.version + 1,
      checked.bindings,
      current.preferences,
    );
    state = { ...state, controlPreferences: next };
    return freezeOutcome({
      ok: true,
      code: SETTINGS_REASONS.CHANGED,
      reason: null,
      changed: true,
      version: next.version,
      action,
      keyCode,
      controlPreferences: next,
      settingsSource: state.settingsSource,
    });
  }

  function setPreference(key, value) {
    const spec = typeof key === 'string' ? SPEC_BY_KEY.get(key) : undefined;
    if (!spec) {
      return refusalOutcome(SETTINGS_REASONS.UNKNOWN_PREFERENCE, {
        key: typeof key === 'string' ? key : null,
        version: state.controlPreferences.version,
        controlPreferences: state.controlPreferences,
        settingsSource: state.settingsSource,
      });
    }
    if (!valueAllowedBySpec(spec, value)) {
      return refusalOutcome(SETTINGS_REASONS.INVALID_PREFERENCE_VALUE, {
        key: spec.key,
        field: key,
        version: state.controlPreferences.version,
        controlPreferences: state.controlPreferences,
        settingsSource: state.settingsSource,
      });
    }
    const current = state.controlPreferences;
    if (Object.is(current.preferences[spec.key], value)) {
      return freezeOutcome({
        ok: true,
        code: SETTINGS_REASONS.UNCHANGED,
        reason: null,
        changed: false,
        version: current.version,
        key: spec.key,
        value,
        controlPreferences: current,
        settingsSource: state.settingsSource,
      });
    }
    const nextPreferences = { ...current.preferences, [spec.key]: value };
    const next = makeControlPreferences(
      current.version + 1,
      current.bindings,
      nextPreferences,
    );
    state = { ...state, controlPreferences: next };
    return freezeOutcome({
      ok: true,
      code: SETTINGS_REASONS.CHANGED,
      reason: null,
      changed: true,
      version: next.version,
      key: spec.key,
      value,
      controlPreferences: next,
      settingsSource: state.settingsSource,
    });
  }

  function reset() {
    const current = state.controlPreferences;
    if (bindingsEqual(current.bindings, DEFAULT_BINDINGS)
      && preferencesEqual(current.preferences, DEFAULT_PREFERENCES)) {
      return freezeOutcome({
        ok: true,
        code: SETTINGS_REASONS.UNCHANGED,
        reason: null,
        changed: false,
        version: current.version,
        controlPreferences: current,
        settingsSource: state.settingsSource,
      });
    }
    const next = makeControlPreferences(
      current.version + 1,
      DEFAULT_BINDINGS,
      DEFAULT_PREFERENCES,
    );
    state = { ...state, controlPreferences: next };
    return freezeOutcome({
      ok: true,
      code: SETTINGS_REASONS.CHANGED,
      reason: null,
      changed: true,
      version: next.version,
      controlPreferences: next,
      settingsSource: state.settingsSource,
    });
  }

  function markPersisted() {
    if (state.settingsSource !== SETTINGS_SOURCES.REPOSITORY || state.settingsSourceReason !== null) {
      state = {
        ...state,
        settingsSource: SETTINGS_SOURCES.REPOSITORY,
        settingsSourceReason: null,
      };
    }
    return snapshot();
  }

  function toRecord() {
    const cp = state.controlPreferences;
    return {
      playerId,
      body: {
        settingsVersion: SETTINGS_SCHEMA_VERSION,
        controlPreferences: {
          schemaVersion: cp.schemaVersion,
          version: cp.version,
          bindings: orderedBindings(cp.bindings),
          preferences: orderedPreferences(cp.preferences),
        },
      },
    };
  }

  return Object.freeze({
    playerId,
    snapshot,
    applyRow,
    applyLoad,
    remap,
    setPreference,
    reset,
    markPersisted,
    toRecord,
    get version() {
      return state.controlPreferences.version;
    },
    get bindings() {
      return state.controlPreferences.bindings;
    },
    get preferences() {
      return state.controlPreferences.preferences;
    },
    get settingsSource() {
      return state.settingsSource;
    },
    resolveAction(code) {
      return resolveSettingsAction(state.controlPreferences, code);
    },
    evaluateKey(input) {
      return evaluateSettingsKey(state.controlPreferences, input);
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Settings service with repository persistence (settings store, playerId)    */
/* -------------------------------------------------------------------------- */

function describeError(error, fallback) {
  if (!error) return fallback;
  let message = fallback;
  try {
    if (typeof error.message === 'string' && error.message) message = error.message.slice(0, 256);
    else message = String(error).slice(0, 256);
  } catch {
    message = fallback;
  }
  return message;
}

/**
 * Create the settings service used by the composition root. When a repository
 * is injected it opens/claims/reads on `init()` and writes only real changes to
 * the `settings` store under key `playerId`. Without a usable repository or Web
 * Locks writer role, changes still apply in memory and report
 * `SETTINGS_APPLIED_NOT_SAVED` with the real persistence reason.
 */
export function createSettingsService(options = {}) {
  const inspectedOptions = inspectPlainRecord(options);
  if (!inspectedOptions.ok) {
    throw new TypeError(`createSettingsService options must be a plain object (${inspectedOptions.code})`);
  }
  for (const name of inspectedOptions.names) {
    if (name !== 'playerId' && name !== 'repository') {
      throw new TypeError(`unknown createSettingsService option "${name}" (${SETTINGS_REASONS.UNKNOWN_FIELD})`);
    }
  }
  const playerId = normalizePlayerId(
    inspectedOptions.has('playerId') ? inspectedOptions.get('playerId') : undefined,
  );
  let repository = null;
  if (inspectedOptions.has('repository') && inspectedOptions.get('repository') !== null) {
    repository = inspectedOptions.get('repository');
    if (typeof repository !== 'object'
      || typeof repository.open !== 'function'
      || typeof repository.claim !== 'function'
      || typeof repository.get !== 'function'
      || typeof repository.put !== 'function') {
      throw new TypeError('repository port must provide open/claim/get/put');
    }
  }

  const controller = createSettings({ playerId });
  let disposed = false;
  let initPromise = null;
  let mutationSerial = 0;
  let lastSavedVersion = 0;
  let saveChain = Promise.resolve();
  let listeners = [];
  let storage = {
    state: SETTINGS_STORAGE_STATES.UNOPENED,
    role: 'NONE',
    code: null,
    reason: null,
    schemaVersion: null,
    lastLoad: null,
    lastSave: null,
  };

  function storageSnapshot() {
    return {
      state: storage.state,
      role: storage.role,
      code: storage.code,
      reason: storage.reason,
      schemaVersion: storage.schemaVersion,
      lastLoad: storage.lastLoad ? { ...storage.lastLoad } : null,
      lastSave: storage.lastSave ? { ...storage.lastSave } : null,
    };
  }

  function emit(kind, outcome) {
    if (listeners.length === 0) return;
    const event = deepFreeze({
      kind,
      settings: controller.snapshot(),
      outcome: outcome || null,
    });
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // Observers cannot corrupt authoritative settings state.
      }
    }
  }

  function currentRead() {
    const snapshot = controller.snapshot();
    const cp = snapshot.controlPreferences;
    const actionRows = MODE_ACTIONS.map((action) => {
      const keyCode = cp.bindings[action];
      return Object.freeze({
        action,
        label: SETTINGS_ACTION_LABELS[action],
        keyCode,
        keyLabel: keyCode === null ? 'Unbound' : keyLabelForCode(keyCode),
        bound: keyCode !== null,
      });
    });
    const preferenceRows = SETTINGS_PREFERENCE_SPECS.map((spec) => Object.freeze({
      key: spec.key,
      label: spec.label,
      value: cp.preferences[spec.key],
      valueLabel: preferenceValueLabel(spec.key, cp.preferences[spec.key]),
      options: spec.values,
      optionLabels: spec.optionLabels,
    }));
    return deepFreeze({
      ...snapshot,
      actionRows,
      preferenceRows,
      reservedKeys: SETTINGS_RESERVED_KEYS,
      settingsHotkey: SETTINGS_HOTKEY,
      storage: storageSnapshot(),
    });
  }

  async function persistLatest() {
    const snapshot = controller.snapshot();
    const version = snapshot.controlPreferences.version;
    if (storage.state !== SETTINGS_STORAGE_STATES.READY || !repository) {
      const code = storage.code
        || (storage.state === SETTINGS_STORAGE_STATES.UNAVAILABLE
          ? SETTINGS_REASONS.STORAGE_UNAVAILABLE
          : SETTINGS_REASONS.NOT_READY);
      const outcome = freezeOutcome({
        ok: false,
        code,
        reason: code,
        version,
        status: 'REJECTED',
        persisted: false,
      });
      storage = {
        ...storage,
        lastSave: { ok: false, code, reason: code, status: 'REJECTED', version },
      };
      return outcome;
    }
    if (repository.role !== 'WRITER') {
      const reason = repository.reason
        || storage.reason
        || storage.code
        || SETTINGS_REASONS.WRITER_REQUIRED;
      const outcome = freezeOutcome({
        ok: false,
        code: SETTINGS_REASONS.WRITER_REQUIRED,
        reason,
        version,
        status: 'REJECTED',
        persisted: false,
      });
      storage = {
        ...storage,
        lastSave: {
          ok: false,
          code: SETTINGS_REASONS.WRITER_REQUIRED,
          reason,
          status: 'REJECTED',
          version,
        },
      };
      return outcome;
    }
    if (version === lastSavedVersion) {
      return freezeOutcome({
        ok: true,
        code: SETTINGS_REASONS.SAVED,
        reason: null,
        version,
        status: 'ALREADY_DURABLE',
        persisted: true,
      });
    }
    const record = controller.toRecord();
    let result;
    try {
      result = await repository.put(SETTINGS_STORE, record);
    } catch (error) {
      result = {
        ok: false,
        status: 'REJECTED',
        code: error && error.code ? error.code : SETTINGS_REASONS.NOT_SAVED,
        message: describeError(error, 'Settings save failed'),
      };
    }
    const committed = Boolean(
      result
      && (result.status === 'COMMITTED'
        || result.status === 'CRASHED_AFTER_COMMIT'
        || (result.committed === true && result.ok !== false)),
    );
    if (committed) {
      lastSavedVersion = version;
      controller.markPersisted();
      storage = {
        ...storage,
        code: null,
        reason: null,
        lastSave: {
          ok: true,
          code: SETTINGS_REASONS.SAVED,
          reason: null,
          status: result.status || 'COMMITTED',
          version,
        },
      };
      return freezeOutcome({
        ok: true,
        code: SETTINGS_REASONS.SAVED,
        reason: null,
        version,
        status: result.status || 'COMMITTED',
        persisted: true,
      });
    }
    const code = (result && result.code) || SETTINGS_REASONS.NOT_SAVED;
    const reason = (result && result.details && result.details.reason)
      || (result && result.reason)
      || code;
    storage = {
      ...storage,
      lastSave: {
        ok: false,
        code,
        reason,
        status: (result && result.status) || 'REJECTED',
        version,
      },
    };
    return freezeOutcome({
      ok: false,
      code,
      reason,
      version,
      status: (result && result.status) || 'REJECTED',
      persisted: false,
    });
  }

  function schedulePersist() {
    const run = saveChain.then(persistLatest, persistLatest);
    saveChain = run.then(() => undefined, () => undefined);
    return run;
  }

  function applyDefaultsLoad(source, reason, code) {
    const loaded = {
      ok: false,
      code: code || reason || SETTINGS_REASONS.STORAGE_UNAVAILABLE,
      reason: reason || code || SETTINGS_REASONS.STORAGE_UNAVAILABLE,
      settingsSource: source,
      settingsSourceReason: reason || code || SETTINGS_REASONS.STORAGE_UNAVAILABLE,
      controlPreferences: defaultControlPreferences(),
    };
    const applied = controller.applyLoad(loaded);
    emit('LOAD', applied);
    return applied;
  }

  async function performInit() {
    const serialAtStart = mutationSerial;
    if (!repository) {
      const code = SETTINGS_REASONS.STORAGE_UNAVAILABLE;
      storage = {
        state: SETTINGS_STORAGE_STATES.UNAVAILABLE,
        role: 'NONE',
        code,
        reason: code,
        schemaVersion: null,
        lastLoad: { ok: false, code, reason: code, settingsSource: SETTINGS_SOURCES.DEFAULTS_UNAVAILABLE },
        lastSave: null,
      };
      const applied = applyDefaultsLoad(SETTINGS_SOURCES.DEFAULTS_UNAVAILABLE, code, code);
      return freezeOutcome({ ...applied, ok: false, reason: code, storage: storageSnapshot() });
    }

    storage = {
      state: SETTINGS_STORAGE_STATES.OPENING,
      role: 'NONE',
      code: null,
      reason: null,
      schemaVersion: null,
      lastLoad: null,
      lastSave: null,
    };
    let opened;
    try {
      opened = await repository.open();
    } catch (error) {
      opened = {
        ok: false,
        code: error && error.code ? error.code : SETTINGS_REASONS.OPEN_FAILED,
        reason: error && error.code ? error.code : SETTINGS_REASONS.OPEN_FAILED,
        message: describeError(error, 'Settings repository open failed'),
      };
    }
    if (disposed) {
      return freezeOutcome({
        ok: false,
        code: SETTINGS_REASONS.DISPOSED,
        reason: SETTINGS_REASONS.DISPOSED,
        storage: storageSnapshot(),
      });
    }
    if (!opened || opened.ok !== true) {
      const code = (opened && opened.code) || SETTINGS_REASONS.OPEN_FAILED;
      const reason = (opened && opened.reason) || code;
      storage = {
        state: SETTINGS_STORAGE_STATES.UNAVAILABLE,
        role: 'NONE',
        code,
        reason,
        schemaVersion: null,
        lastLoad: { ok: false, code, reason, settingsSource: SETTINGS_SOURCES.DEFAULTS_UNAVAILABLE },
        lastSave: null,
      };
      const applied = applyDefaultsLoad(SETTINGS_SOURCES.DEFAULTS_UNAVAILABLE, reason, code);
      return freezeOutcome({
        ...applied,
        ok: false,
        code,
        reason,
        message: opened && opened.message ? String(opened.message) : undefined,
        storage: storageSnapshot(),
      });
    }

    storage.state = SETTINGS_STORAGE_STATES.READY;
    storage.role = repository.role || 'NONE';
    storage.schemaVersion = repository.schemaVersion ?? opened.schemaVersion ?? null;

    let claim;
    try {
      claim = await repository.claim();
    } catch (error) {
      claim = {
        ok: false,
        code: error && error.code ? error.code : SETTINGS_REASONS.WRITER_REQUIRED,
        reason: error && error.code ? error.code : SETTINGS_REASONS.WRITER_REQUIRED,
      };
    }
    if (disposed) {
      return freezeOutcome({
        ok: false,
        code: SETTINGS_REASONS.DISPOSED,
        reason: SETTINGS_REASONS.DISPOSED,
        storage: storageSnapshot(),
      });
    }
    storage.role = repository.role || storage.role;
    if (claim && claim.ok === true) {
      storage.code = null;
      storage.reason = null;
    } else {
      storage.code = (claim && claim.code) || SETTINGS_REASONS.WRITER_REQUIRED;
      storage.reason = (claim && claim.reason) || storage.code;
    }

    let row;
    let readError = null;
    try {
      row = await repository.get(SETTINGS_STORE, playerId);
    } catch (error) {
      readError = error;
    }
    if (disposed) {
      return freezeOutcome({
        ok: false,
        code: SETTINGS_REASONS.DISPOSED,
        reason: SETTINGS_REASONS.DISPOSED,
        storage: storageSnapshot(),
      });
    }
    if (readError) {
      const code = readError && readError.code ? readError.code : SETTINGS_REASONS.LOAD_FAILED;
      storage.lastLoad = {
        ok: false,
        code,
        reason: code,
        settingsSource: SETTINGS_SOURCES.DEFAULTS_UNAVAILABLE,
      };
      const applied = applyDefaultsLoad(SETTINGS_SOURCES.DEFAULTS_UNAVAILABLE, code, code);
      return freezeOutcome({ ...applied, ok: false, code, reason: code, storage: storageSnapshot() });
    }

    const loaded = loadSettingsFromRow(row, { playerId });
    storage.lastLoad = {
      ok: loaded.ok,
      code: loaded.code,
      reason: loaded.reason ?? null,
      settingsSource: loaded.settingsSource,
    };
    if (mutationSerial === serialAtStart) {
      const applied = controller.applyLoad(loaded);
      emit('LOAD', applied);
      return freezeOutcome({ ...applied, storage: storageSnapshot() });
    }
    return freezeOutcome({
      ok: true,
      code: 'LOCAL_CHANGES_KEPT',
      reason: null,
      loaded: false,
      version: controller.version,
      playerId,
      settingsSource: controller.settingsSource,
      settingsSourceReason: controller.snapshot().settingsSourceReason,
      controlPreferences: controller.controlPreferences,
      storage: storageSnapshot(),
    });
  }

  function ensureInit() {
    if (!initPromise) {
      if (disposed) {
        initPromise = Promise.resolve(freezeOutcome({
          ok: false,
          code: SETTINGS_REASONS.DISPOSED,
          reason: SETTINGS_REASONS.DISPOSED,
          storage: storageSnapshot(),
        }));
      } else {
        if (repository) storage.state = SETTINGS_STORAGE_STATES.OPENING;
        initPromise = performInit().catch((error) => {
          const code = error && error.code ? error.code : SETTINGS_REASONS.OPEN_FAILED;
          storage = {
            state: SETTINGS_STORAGE_STATES.UNAVAILABLE,
            role: 'NONE',
            code,
            reason: code,
            schemaVersion: null,
            lastLoad: {
              ok: false,
              code,
              reason: code,
              settingsSource: SETTINGS_SOURCES.DEFAULTS_UNAVAILABLE,
            },
            lastSave: storage.lastSave,
          };
          const applied = applyDefaultsLoad(SETTINGS_SOURCES.DEFAULTS_UNAVAILABLE, code, code);
          return freezeOutcome({ ...applied, ok: false, code, reason: code, storage: storageSnapshot() });
        });
      }
    }
    return initPromise;
  }

  async function finishMutation(outcome, initP) {
    await initP;
    const save = await schedulePersist();
    const latest = controller.snapshot();
    return freezeOutcome({
      ...outcome,
      version: outcome.version,
      controlPreferences: latest.controlPreferences,
      settingsSource: latest.settingsSource,
      settingsSourceReason: latest.settingsSourceReason,
      persisted: save.ok === true,
      persistenceCode: save.ok ? SETTINGS_REASONS.SAVED : SETTINGS_REASONS.NOT_SAVED,
      persistenceReason: save.ok ? null : (save.reason || save.code || SETTINGS_REASONS.NOT_SAVED),
      saveResult: save,
    });
  }

  async function remap(action, keyCode) {
    if (disposed) {
      return refusalOutcome(SETTINGS_REASONS.DISPOSED, {
        action: typeof action === 'string' ? action : null,
        keyCode: typeof keyCode === 'string' || keyCode === null ? keyCode : null,
        version: controller.version,
        controlPreferences: controller.controlPreferences,
        settingsSource: controller.settingsSource,
      });
    }
    const initP = ensureInit();
    const outcome = controller.remap(action, keyCode);
    if (!outcome.ok || !outcome.changed) return outcome;
    mutationSerial += 1;
    emit('CHANGE', outcome);
    return finishMutation(outcome, initP);
  }

  async function setPreference(key, value) {
    if (disposed) {
      return refusalOutcome(SETTINGS_REASONS.DISPOSED, {
        key: typeof key === 'string' ? key : null,
        version: controller.version,
        controlPreferences: controller.controlPreferences,
        settingsSource: controller.settingsSource,
      });
    }
    const initP = ensureInit();
    const outcome = controller.setPreference(key, value);
    if (!outcome.ok || !outcome.changed) return outcome;
    mutationSerial += 1;
    emit('CHANGE', outcome);
    return finishMutation(outcome, initP);
  }

  async function cyclePreference(key) {
    const spec = typeof key === 'string' ? SPEC_BY_KEY.get(key) : undefined;
    if (!spec) {
      return refusalOutcome(SETTINGS_REASONS.UNKNOWN_PREFERENCE, {
        key: typeof key === 'string' ? key : null,
        version: controller.version,
        controlPreferences: controller.controlPreferences,
        settingsSource: controller.settingsSource,
      });
    }
    const current = controller.preferences[spec.key];
    const next = nextPreferenceValue(spec.key, current);
    return setPreference(spec.key, next);
  }

  async function reset() {
    if (disposed) {
      return refusalOutcome(SETTINGS_REASONS.DISPOSED, {
        version: controller.version,
        controlPreferences: controller.controlPreferences,
        settingsSource: controller.settingsSource,
      });
    }
    const initP = ensureInit();
    const outcome = controller.reset();
    if (!outcome.ok || !outcome.changed) return outcome;
    mutationSerial += 1;
    emit('CHANGE', outcome);
    return finishMutation(outcome, initP);
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('settings listener must be a function');
    listeners.push(listener);
    return () => {
      const index = listeners.indexOf(listener);
      if (index !== -1) listeners.splice(index, 1);
    };
  }

  async function dispose() {
    if (disposed) {
      return freezeOutcome({ ok: true, code: SETTINGS_REASONS.DISPOSED, alreadyDisposed: true });
    }
    disposed = true;
    listeners = [];
    if (initPromise) {
      try {
        await initPromise;
      } catch {
        // Initialisation failures already resolved to explicit outcomes.
      }
    }
    try {
      await saveChain;
    } catch {
      // Save failures are reported through mutation outcomes.
    }
    if (repository && typeof repository.dispose === 'function') {
      try {
        await repository.dispose();
      } catch (error) {
        return freezeOutcome({
          ok: false,
          code: error && error.code ? error.code : SETTINGS_REASONS.NOT_SAVED,
          reason: error && error.code ? error.code : SETTINGS_REASONS.NOT_SAVED,
          message: describeError(error, 'Settings repository dispose failed'),
        });
      }
    }
    return freezeOutcome({ ok: true, code: SETTINGS_REASONS.DISPOSED });
  }

  function status() {
    const snapshot = controller.snapshot();
    return freezeOutcome({
      ...storageSnapshot(),
      playerId,
      version: snapshot.version,
      settingsSource: snapshot.settingsSource,
      settingsSourceReason: snapshot.settingsSourceReason,
    });
  }

  async function restoreSnapshot(snapshotInput, options = {}) {
    if (disposed) {
      return refusalOutcome(SETTINGS_REASONS.DISPOSED, {
        version: controller.version,
        controlPreferences: controller.controlPreferences,
        settingsSource: controller.settingsSource,
      });
    }
    const checked = validateSettingsSnapshot(snapshotInput, { ...options, playerId });
    if (!checked.ok) return checked;
    const initP = ensureInit();
    try {
      await initP;
    } catch {
      // Initialisation failures already resolved; restore still applies in memory.
    }
    if (disposed) {
      return refusalOutcome(SETTINGS_REASONS.DISPOSED, {
        version: controller.version,
        controlPreferences: controller.controlPreferences,
        settingsSource: controller.settingsSource,
      });
    }
    const current = controller.snapshot();
    if (checked.version < controller.version) {
      return freezeOutcome({
        ok: false,
        code: SETTINGS_REASONS.STALE_VERSION,
        reason: SETTINGS_REASONS.STALE_VERSION,
        field: 'version',
        version: checked.version,
        currentVersion: controller.version,
      });
    }
    if (checked.version === controller.version) {
      const same = canonicalSettingsCompare(checked.controlPreferences, current.controlPreferences);
      if (!same) {
        return freezeOutcome({
          ok: false,
          code: SETTINGS_REASONS.VERSION_CONFLICT,
          reason: SETTINGS_REASONS.VERSION_CONFLICT,
          field: 'version',
          version: checked.version,
        });
      }
      return freezeOutcome({
        ok: true,
        code: SETTINGS_REASONS.LOADED,
        reason: null,
        changed: false,
        unchanged: true,
        loaded: true,
        loadedFromRow: false,
        version: controller.version,
        playerId,
        settingsSource: current.settingsSource,
        settingsSourceReason: current.settingsSourceReason,
        controlPreferences: current.controlPreferences,
        storage: storageSnapshot(),
      });
    }
    mutationSerial += 1;
    const applied = controller.applyLoad({
      ok: true,
      code: SETTINGS_REASONS.LOADED,
      loadedFromRow: false,
      settingsSource: checked.settingsSource,
      settingsSourceReason: checked.settingsSourceReason,
      controlPreferences: checked.controlPreferences,
    });
    emit('LOAD', applied);
    return freezeOutcome({
      ...applied,
      changed: true,
      restored: true,
      storage: storageSnapshot(),
    });
  }

  return Object.freeze({
    playerId,
    init: ensureInit,
    remap,
    setPreference,
    cyclePreference,
    reset,
    read: currentRead,
    snapshot: () => controller.snapshot(),
    restoreSnapshot,
    status,
    subscribe,
    dispose,
    resolveAction(code) {
      return resolveSettingsAction(controller.snapshot(), code);
    },
    evaluateKey(input) {
      return evaluateSettingsKey(controller.snapshot(), input);
    },
    get version() {
      return controller.version;
    },
    get controlPreferences() {
      return controller.snapshot().controlPreferences;
    },
    get bindings() {
      return controller.bindings;
    },
    get preferences() {
      return controller.preferences;
    },
    get settingsSource() {
      return controller.snapshot().settingsSource;
    },
  });
}
