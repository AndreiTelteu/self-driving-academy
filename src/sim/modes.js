/**
 * Control authority and driving modes (PBI 290): pure AUTO / MANUAL / LEARNING
 * authority, one PLAYER seat, atomic tick-batched transitions, deterministic
 * segment open/close records, remappable abstract actions and host input gates.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, Three.js, wall clock,
 * timers, network or unseeded randomness. The controller never owns or writes
 * vehicle physics, position, heading or speed, and never adds global listeners.
 * Every accepted transition is applied on an exact consecutive 120 Hz tick in
 * one atomic batch: the old segment closes and the new segment opens on that
 * same tick, `learningEligible` is true only for an open LEARNING segment whose
 * host eligibility fact was true at open, and at most one PLAYER seat exists
 * across the fleet at any time. Duplicate or contradictory simultaneous claims
 * reject the whole batch (never last-writer-wins); malformed, foreign-context,
 * wrong-tick, accessor/symbol/extra-field or host-blocked requests are refused
 * with closed codes before any authority mutation. Selection/camera is separate
 * from the seat; an explicit vehicle change closes the old PLAYER segment with
 * `VEHICLE_SWITCH` and releases the seat while the new vehicle stays `AUTO`.
 * Pause/focus/hidden/pagehide/remap/disposal clear pending input without
 * advancing ticks or losing open segments, and resumed steps must continue on
 * the exact next tick. Optional event-bus publication uses validated versioned
 * `CONTROL_MODE_CHANGED` envelopes and optional `keyboardClear` /
 * `controllerActuate` ports expose real faults without pretending rollback.
 *
 * Contract: `createControlAuthority(options)` returns the controller described
 * below. Pure helpers export the closed transition table, segment/header copy
 * builders, binding validation and key evaluation.
 */

import { TICK_HZ, FIXED_DT, defineEventType } from './events.js';

export const MODES_VERSION = '290-control-authority-v1';
export const MODES_SCHEMA_VERSION = 1;
export const MODES_UNITS = 'SI';
export const MODES_TICK_HZ = TICK_HZ;
export const MODES_FIXED_DT = FIXED_DT;

/** Hard finite bounds (AUTOPILOT.md §3.1). */
export const MODE_LIMITS = Object.freeze({
  maxVehicles: 110,
  maxRequests: 110,
  idCodeUnits: 256,
  keyCodeUnits: 64,
});

export const CONTROL_MODES = Object.freeze(['AUTO', 'MANUAL', 'LEARNING']);
export const CONTROL_MODE = Object.freeze({
  AUTO: 'AUTO',
  MANUAL: 'MANUAL',
  LEARNING: 'LEARNING',
});

export const SEAT_KINDS = Object.freeze({
  AUTONOMY: 'AUTONOMY',
  PLAYER: 'PLAYER',
});

/** Abstract remappable mode actions (never bound to base M/L/G keys). */
export const MODE_ACTIONS = Object.freeze([
  'TAKE_MANUAL',
  'REQUEST_LEARNING',
  'RETURN_TO_AUTO',
  'LEAVE_LEARNING',
]);
export const MODE_ACTION = Object.freeze({
  TAKE_MANUAL: 'TAKE_MANUAL',
  REQUEST_LEARNING: 'REQUEST_LEARNING',
  RETURN_TO_AUTO: 'RETURN_TO_AUTO',
  LEAVE_LEARNING: 'LEAVE_LEARNING',
});
export const VEHICLE_SWITCH_ACTION = 'VEHICLE_SWITCH';

/**
 * Closed six-transition table from AUTOPILOT.md §3.1. Each entry freezes the
 * target mode, old-segment close reason, whether a new segment opens and how
 * `learningEligible` is derived.
 */
export const MODE_TRANSITIONS = Object.freeze({
  AUTO: Object.freeze({
    TAKE_MANUAL: Object.freeze({
      to: 'MANUAL',
      closeReason: null,
      opensSegment: true,
      learningEligible: false,
      fromHost: false,
    }),
    REQUEST_LEARNING: Object.freeze({
      to: 'LEARNING',
      closeReason: null,
      opensSegment: true,
      learningEligible: false,
      fromHost: true,
    }),
  }),
  MANUAL: Object.freeze({
    RETURN_TO_AUTO: Object.freeze({
      to: 'AUTO',
      closeReason: 'RETURN_TO_AUTO',
      opensSegment: false,
      learningEligible: false,
      fromHost: false,
    }),
    REQUEST_LEARNING: Object.freeze({
      to: 'LEARNING',
      closeReason: 'MODE_CHANGE',
      opensSegment: true,
      learningEligible: false,
      fromHost: true,
    }),
  }),
  LEARNING: Object.freeze({
    RETURN_TO_AUTO: Object.freeze({
      to: 'AUTO',
      closeReason: 'RETURN_TO_AUTO',
      opensSegment: false,
      learningEligible: false,
      fromHost: false,
    }),
    LEAVE_LEARNING: Object.freeze({
      to: 'MANUAL',
      closeReason: 'MODE_CHANGE',
      opensSegment: true,
      learningEligible: false,
      fromHost: false,
    }),
  }),
});

export const SEGMENT_STATES = Object.freeze({
  OPEN: 'OPEN',
  CLOSED: 'CLOSED',
});

/** Segment close reasons owned by the mode contract (plus documented future). */
export const SEGMENT_CLOSE_REASONS = Object.freeze({
  RETURN_TO_AUTO: 'RETURN_TO_AUTO',
  MODE_CHANGE: 'MODE_CHANGE',
  VEHICLE_SWITCH: 'VEHICLE_SWITCH',
  RIDE_COMPLETED: 'RIDE_COMPLETED',
  SHUTDOWN: 'SHUTDOWN',
  PROFILE_CHANGE: 'PROFILE_CHANGE',
  INCOMPLETE: 'INCOMPLETE',
});

/**
 * HUD label contract from AUTOPILOT.md §3.1: AUTO is AI driving, MANUAL is
 * human driving with learning off, LEARNING is human driving with city
 * learning plus the real `learningEligible` flag and subject identity.
 */
export const MODE_HUD_LABELS = Object.freeze({
  AUTO: 'AI DRIVING',
  MANUAL: 'HUMAN DRIVING - LEARNING OFF',
  LEARNING: 'HUMAN DRIVING - CITY LEARNING',
});

/** Closed refusal/result codes used across the authority contract. */
export const MODE_REASONS = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  MALFORMED_REQUEST: 'MALFORMED_REQUEST',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_TICK: 'INVALID_TICK',
  TICK_NOT_NEXT: 'TICK_NOT_NEXT',
  TICK_NOT_CURRENT: 'TICK_NOT_CURRENT',
  INVALID_ACTION: 'INVALID_ACTION',
  INVALID_VEHICLE_ID: 'INVALID_VEHICLE_ID',
  UNKNOWN_VEHICLE: 'UNKNOWN_VEHICLE',
  DUPLICATE_VEHICLE_ID: 'DUPLICATE_VEHICLE_ID',
  VEHICLE_LIMIT: 'VEHICLE_LIMIT',
  REQUEST_LIMIT: 'REQUEST_LIMIT',
  INVALID_INCARNATION: 'INVALID_INCARNATION',
  STALE_INCARNATION: 'STALE_INCARNATION',
  INVALID_IDENTITY: 'INVALID_IDENTITY',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_BINDING: 'INVALID_BINDING',
  INVALID_KEY_CODE: 'INVALID_KEY_CODE',
  UNKNOWN_ACTION: 'UNKNOWN_ACTION',
  DUPLICATE_BINDING: 'DUPLICATE_BINDING',
  RESERVED_KEY_COLLISION: 'RESERVED_KEY_COLLISION',
  MODIFIER_KEY_FORBIDDEN: 'MODIFIER_KEY_FORBIDDEN',
  INVALID_ELIGIBILITY: 'INVALID_ELIGIBILITY',
  FOREIGN_SESSION: 'FOREIGN_SESSION',
  FOREIGN_WORLD_EPOCH: 'FOREIGN_WORLD_EPOCH',
  FOREIGN_LEARNING_EPOCH: 'FOREIGN_LEARNING_EPOCH',
  PAUSED: 'PAUSED',
  SUSPENDED: 'SUSPENDED',
  PAGE_HIDDEN: 'PAGE_HIDDEN',
  PAGE_HIDE: 'PAGE_HIDE',
  FOCUS_LOST: 'FOCUS_LOST',
  EDITABLE_FOCUS: 'EDITABLE_FOCUS',
  DIALOG_OPEN: 'DIALOG_OPEN',
  PANEL_OPEN: 'PANEL_OPEN',
  IME_COMPOSING: 'IME_COMPOSING',
  MODIFIER_ONLY: 'MODIFIER_ONLY',
  REMAP_IN_PROGRESS: 'REMAP_IN_PROGRESS',
  INPUT_BLOCKED: 'INPUT_BLOCKED',
  REPEAT_IGNORED: 'REPEAT_IGNORED',
  MODIFIER_SHORTCUT_REJECTED: 'MODIFIER_SHORTCUT_REJECTED',
  INVALID_TRANSITION: 'INVALID_TRANSITION',
  DUPLICATE_REQUEST: 'DUPLICATE_REQUEST',
  CONTRADICTORY_CLAIMS: 'CONTRADICTORY_CLAIMS',
  MULTIPLE_PLAYER_SEATS: 'MULTIPLE_PLAYER_SEATS',
  STALE_INPUT_FILTER: 'STALE_INPUT_FILTER',
  STALE_INPUT_TICK: 'STALE_INPUT_TICK',
  FOREIGN_VEHICLE: 'FOREIGN_VEHICLE',
  NO_PLAYER_SEAT: 'NO_PLAYER_SEAT',
  DISPOSED: 'DISPOSED',
  FAULTED: 'FAULTED',
  KEYBOARD_CLEAR_FAULT: 'KEYBOARD_CLEAR_FAULT',
  CONTROLLER_ACTUATION_FAULT: 'CONTROLLER_ACTUATION_FAULT',
  RESET_REQUIRES_NEW_SESSION_OR_EPOCH: 'RESET_REQUIRES_NEW_SESSION_OR_EPOCH',
  EVENT_REGISTRATION_FAILED: 'EVENT_REGISTRATION_FAILED',
  /** Target mode-contract diagnostics (AUTOPILOT.md §3.1). */
  PHYSICS_POSITION_STEP: 'PHYSICS_POSITION_STEP',
  PHYSICS_SPEED: 'PHYSICS_SPEED',
  PHYSICS_HEADING: 'PHYSICS_HEADING',
  PHYSICS_TICK: 'PHYSICS_TICK',
  PLAYER_SEAT_IDENTITY: 'PLAYER_SEAT_IDENTITY',
  PLAYER_SEAT_MODE: 'PLAYER_SEAT_MODE',
  MISSING_CLOSED_SEGMENT: 'MISSING_CLOSED_SEGMENT',
  WRONG_CLOSED_SEGMENT: 'WRONG_CLOSED_SEGMENT',
});

/** Fail-closed diagnostics from the documented mode-contract harness shape. */
export const MODE_DIAGNOSTICS = Object.freeze({
  PHYSICS_POSITION_STEP: MODE_REASONS.PHYSICS_POSITION_STEP,
  PHYSICS_SPEED: MODE_REASONS.PHYSICS_SPEED,
  PHYSICS_HEADING: MODE_REASONS.PHYSICS_HEADING,
  PHYSICS_TICK: MODE_REASONS.PHYSICS_TICK,
  PLAYER_SEAT_IDENTITY: MODE_REASONS.PLAYER_SEAT_IDENTITY,
  PLAYER_SEAT_MODE: MODE_REASONS.PLAYER_SEAT_MODE,
  MULTIPLE_PLAYER_SEATS: MODE_REASONS.MULTIPLE_PLAYER_SEATS,
  MISSING_CLOSED_SEGMENT: MODE_REASONS.MISSING_CLOSED_SEGMENT,
  WRONG_CLOSED_SEGMENT: MODE_REASONS.WRONG_CLOSED_SEGMENT,
});

/** Closed host facts synchronized by the composition root / UI host. */
export const HOST_CONTEXT_FIELDS = Object.freeze([
  'paused',
  'focusLost',
  'hiddenPage',
  'pageHide',
  'editableFocus',
  'dialogOpen',
  'panelOpen',
  'imeComposing',
  'modifierOnly',
  'inputBlocked',
  'remapInProgress',
]);

/** Closed reasons passed to the optional `keyboardClear` host port. */
export const INPUT_CLEAR_REASONS = Object.freeze({
  PAUSE: 'PAUSE',
  FOCUS_LOST: 'FOCUS_LOST',
  PAGE_HIDDEN: 'PAGE_HIDDEN',
  PAGE_HIDE: 'PAGE_HIDE',
  REMAP: 'REMAP',
  HANDOFF: 'HANDOFF',
  SEAT_RELEASE: 'SEAT_RELEASE',
  DIALOG: 'DIALOG',
  IME: 'IME',
  BLOCKED: 'BLOCKED',
  DISPOSE: 'DISPOSE',
  RESET: 'RESET',
});

/**
 * Current base command map (mirrors `src/main.js` `commands` and the base
 * documented keys). These keys remain untouched: new mode actions never claim
 * `KeyM` (mute), `KeyL` (light), `KeyG` (vehicle) or any other base key.
 */
export const BASE_COMMAND_BINDINGS = Object.freeze({
  KeyI: 'photo',
  Home: 'home',
  KeyL: 'light',
  KeyJ: 'tour',
  KeyR: 'race',
  KeyY: 'demo',
  KeyQ: 'route',
  KeyT: 'weather',
  KeyC: 'cam',
  KeyG: 'vehicle',
  KeyV: 'color',
  KeyH: 'hud',
  KeyB: 'reset',
  KeyF: 'fullscreen',
  KeyM: 'muted',
  F2: 'learning',
  F4: 'missions',
  F3: 'fps',
  KeyX: 'free',
  KeyO: 'settings',
  KeyK: 'kpi',
});
export const BASE_COMMAND_CODES = Object.freeze(Object.keys(BASE_COMMAND_BINDINGS));

/** Base command keys plus driving/menu keys that no mode action may occupy. */
export const BASE_RESERVED_KEYS = Object.freeze([...new Set([
  ...Object.keys(BASE_COMMAND_BINDINGS),
  'Escape',
  'KeyP',
  'Tab',
  'KeyW',
  'KeyA',
  'KeyS',
  'KeyD',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Space',
  'Enter',
  'ShiftLeft',
  'ShiftRight',
  'F5',
])].sort(compareCodeUnits));

/**
 * Documented free proposed keys from FLEET.md §4.6 / AUTOPILOT.md §3.1.
 * `LEAVE_LEARNING` has no concrete base key yet and stays unbound (null);
 * hosts may remap any action to another free key. No new global listeners are
 * installed by this module.
 */
export const PROPOSED_MODE_BINDINGS = Object.freeze({
  TAKE_MANUAL: 'KeyE',
  REQUEST_LEARNING: 'KeyU',
  RETURN_TO_AUTO: 'KeyZ',
  LEAVE_LEARNING: null,
});

const MODIFIER_KEY_CODES = new Set([
  'MetaLeft', 'MetaRight', 'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight', 'ShiftLeft', 'ShiftRight',
  'Meta', 'Control', 'Alt', 'Shift', 'OSLeft', 'OSRight',
  'CapsLock', 'Fn', 'FnLock',
]);

export const MODE_EVENT_TYPE = 'CONTROL_MODE_CHANGED';
const MODE_EVENT_SCHEMA = defineEventType(MODE_EVENT_TYPE, {
  entities: { min: 1, max: 1 },
  payload: {
    vehicleId: { type: 'string', minLength: 1, maxLength: 256 },
    action: {
      type: 'enum',
      values: [...MODE_ACTIONS, VEHICLE_SWITCH_ACTION],
    },
    fromMode: { type: 'enum', values: CONTROL_MODES },
    toMode: { type: 'enum', values: CONTROL_MODES },
    closedSegmentId: { type: 'string', nullable: true, minLength: 1, maxLength: 256 },
    openedSegmentId: { type: 'string', nullable: true, minLength: 1, maxLength: 256 },
    learningEligible: { type: 'boolean', nullable: true },
  },
});

/* -------------------------------------------------------------------------- */
/* Generic validation / freezing helpers                                      */
/* -------------------------------------------------------------------------- */

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const KEY_CODE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const REQUEST_FIELDS = Object.freeze([
  'tick', 'vehicleId', 'action', 'sessionId', 'worldEpoch', 'learningEpoch',
  'incarnation',
]);
const VEHICLE_CHANGE_FIELDS = Object.freeze([
  'tick', 'vehicleId', 'sessionId', 'worldEpoch', 'learningEpoch', 'incarnation',
]);
const VEHICLE_FIELDS = Object.freeze([
  'vehicleId', 'incarnation', 'classId', 'playerId', 'profileId', 'baseVersionId',
]);
const STEP_OPTION_FIELDS = Object.freeze(['requests', 'vehicleChange']);
const PACKET_FIELDS = Object.freeze(['vehicleId', 'filterId', 'tick']);
const KEY_EVALUATION_FIELDS = Object.freeze([
  'code', 'bindings', 'repeat', 'metaKey', 'ctrlKey', 'altKey', 'shiftKey',
  'modifierOnly', 'imeComposing', 'editableFocus', 'dialogOpen', 'panelOpen',
  'paused', 'hiddenPage', 'pageHide', 'focusLost', 'inputBlocked',
  'remapInProgress',
]);

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function inspectPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return Object.freeze({ ok: false, reason: MODE_REASONS.NON_PLAIN_OBJECT });
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return Object.freeze({ ok: false, reason: MODE_REASONS.MALFORMED_REQUEST });
  }
  if (proto !== Object.prototype && proto !== null) {
    return Object.freeze({ ok: false, reason: MODE_REASONS.NON_PLAIN_OBJECT });
  }
  let symbols;
  try {
    symbols = Object.getOwnPropertySymbols(value);
  } catch {
    return Object.freeze({ ok: false, reason: MODE_REASONS.MALFORMED_REQUEST });
  }
  if (symbols.length > 0) {
    return Object.freeze({ ok: false, reason: MODE_REASONS.SYMBOL_FIELD });
  }
  let names;
  try {
    names = Object.getOwnPropertyNames(value);
  } catch {
    return Object.freeze({ ok: false, reason: MODE_REASONS.MALFORMED_REQUEST });
  }
  const descriptors = new Map();
  for (const name of names) {
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return Object.freeze({ ok: false, reason: MODE_REASONS.MALFORMED_REQUEST, field: name });
    }
    if (!desc) continue;
    if (desc.get || desc.set) {
      return Object.freeze({ ok: false, reason: MODE_REASONS.ACCESSOR_FIELD, field: name });
    }
    if (!desc.enumerable) {
      return Object.freeze({ ok: false, reason: MODE_REASONS.NON_ENUMERABLE_FIELD, field: name });
    }
    descriptors.set(name, desc);
  }
  return Object.freeze({ ok: true, names: Object.freeze(names), descriptors });
}

function fieldValue(inspected, name) {
  const desc = inspected.descriptors.get(name);
  return desc ? desc.value : undefined;
}

function freezeOutcome(value) {
  return Object.freeze(value);
}

function refuse(reason, extras) {
  const out = { ok: false, reason };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return freezeOutcome(out);
}

function allow(extras) {
  const out = { ok: true };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return freezeOutcome(out);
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

function isBoundedId(value, maxLength = MODE_LIMITS.idCodeUnits) {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > maxLength) return false;
  if (CONTROL_CHARS.test(value)) return false;
  return value.trim().length > 0;
}

function isNullableBoundedId(value) {
  return value === null || isBoundedId(value);
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validateKeyList(keys, label) {
  if (!Array.isArray(keys) && !(keys instanceof Set)) {
    return refuse(MODE_REASONS.INVALID_OPTIONS, { field: label });
  }
  const out = new Set();
  for (const key of keys) {
    if (typeof key !== 'string' || key.length === 0 || key.length > MODE_LIMITS.keyCodeUnits
      || CONTROL_CHARS.test(key)) {
      return refuse(MODE_REASONS.INVALID_OPTIONS, { field: label });
    }
    out.add(key);
  }
  return allow({ keys: out });
}

function rejectUnknownFields(inspected, allowed) {
  const allowedSet = allowed instanceof Set ? allowed : new Set(allowed);
  for (const name of inspected.names) {
    if (!allowedSet.has(name)) {
      return refuse(MODE_REASONS.UNKNOWN_FIELD, { field: name });
    }
  }
  return null;
}

function requireFields(inspected, required) {
  for (const name of required) {
    if (!inspected.descriptors.has(name)) {
      return refuse(MODE_REASONS.MISSING_FIELD, { field: name });
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Pure transition / HUD / binding helpers                                    */
/* -------------------------------------------------------------------------- */

/** Resolve the frozen transition spec for `(fromMode, action)`, or null. */
export function resolveTransition(fromMode, action) {
  if (typeof fromMode !== 'string' || typeof action !== 'string') return null;
  const table = MODE_TRANSITIONS[fromMode];
  if (!table || !Object.prototype.hasOwnProperty.call(table, action)) return null;
  return table[action];
}

export function canTransition(fromMode, action) {
  return resolveTransition(fromMode, action) !== null;
}

export function seatKindForMode(mode) {
  if (mode === CONTROL_MODE.AUTO) return SEAT_KINDS.AUTONOMY;
  if (mode === CONTROL_MODE.MANUAL || mode === CONTROL_MODE.LEARNING) {
    return SEAT_KINDS.PLAYER;
  }
  return null;
}

export function hudLabelForMode(mode) {
  if (!Object.prototype.hasOwnProperty.call(MODE_HUD_LABELS, mode)) return null;
  return MODE_HUD_LABELS[mode];
}

/**
 * Validate and normalize remappable mode bindings. Base command keys
 * (`KeyM`, `KeyL`, `KeyG`, ...) are always reserved even when the caller
 * supplies extra `reservedKeys`; duplicates, modifier-only keys, unknown
 * actions, accessor/symbol/extra fields and malformed codes are refused with
 * closed reasons. Null means "unbound".
 */
export function validateModeBindings(bindings, options = {}) {
  const inspectedOptions = inspectPlainRecord(options === undefined ? {} : options);
  if (!inspectedOptions.ok) return inspectedOptions;
  const unknownOptions = rejectUnknownFields(inspectedOptions, ['reservedKeys', 'requireAll']);
  if (unknownOptions) return unknownOptions;
  const requireAll = inspectedOptions.descriptors.has('requireAll')
    ? fieldValue(inspectedOptions, 'requireAll')
    : false;
  if (typeof requireAll !== 'boolean') {
    return refuse(MODE_REASONS.INVALID_OPTIONS, { field: 'requireAll' });
  }
  const reserved = new Set(BASE_RESERVED_KEYS);
  if (inspectedOptions.descriptors.has('reservedKeys')) {
    const extra = validateKeyList(fieldValue(inspectedOptions, 'reservedKeys'), 'reservedKeys');
    if (!extra.ok) return extra;
    for (const key of extra.keys) reserved.add(key);
  }
  const inspected = inspectPlainRecord(bindings);
  if (!inspected.ok) return inspected;
  const actionSet = new Set(MODE_ACTIONS);
  for (const name of inspected.names) {
    if (!actionSet.has(name)) {
      return refuse(MODE_REASONS.UNKNOWN_ACTION, { action: name });
    }
  }
  if (requireAll) {
    for (const action of MODE_ACTIONS) {
      if (!inspected.descriptors.has(action)) {
        return refuse(MODE_REASONS.MISSING_FIELD, { field: action });
      }
    }
  }
  const normalized = {};
  const seenKeys = new Map();
  for (const action of MODE_ACTIONS) {
    let code = null;
    if (inspected.descriptors.has(action)) {
      code = fieldValue(inspected, action);
      if (code !== null) {
        if (typeof code !== 'string' || !KEY_CODE_PATTERN.test(code)) {
          return refuse(MODE_REASONS.INVALID_KEY_CODE, { action, key: code });
        }
        if (MODIFIER_KEY_CODES.has(code)) {
          return refuse(MODE_REASONS.MODIFIER_KEY_FORBIDDEN, { action, key: code });
        }
        if (reserved.has(code)) {
          return refuse(MODE_REASONS.RESERVED_KEY_COLLISION, { action, key: code });
        }
        if (seenKeys.has(code)) {
          return refuse(MODE_REASONS.DUPLICATE_BINDING, {
            action,
            key: code,
            conflictAction: seenKeys.get(code),
          });
        }
        seenKeys.set(code, action);
      }
    }
    normalized[action] = code;
  }
  return allow({ bindings: deepFreeze(normalized) });
}

/** Resolve a keyboard code against validated bindings to an abstract action. */
export function resolveModeAction(code, bindings = PROPOSED_MODE_BINDINGS) {
  if (typeof code !== 'string' || bindings === null || typeof bindings !== 'object') {
    return null;
  }
  for (const action of MODE_ACTIONS) {
    if (bindings[action] === code) return action;
  }
  return null;
}

/**
 * Pure host-side key evaluation: rejects editable/dialog focus, IME
 * composition, modifier-only shortcuts, auto-repeat and explicit modifiers
 * before resolving an abstract remappable mode action. Never installs a
 * listener or mutates state.
 */
export function evaluateModeKey(input) {
  const inspected = inspectPlainRecord(input);
  if (!inspected.ok) return refuse(inspected.reason, { action: null, field: inspected.field });
  const unknown = rejectUnknownFields(inspected, KEY_EVALUATION_FIELDS);
  if (unknown) return refuse(unknown.reason, { action: null, field: unknown.field });
  if (!inspected.descriptors.has('code')) {
    return refuse(MODE_REASONS.MISSING_FIELD, { action: null, field: 'code' });
  }
  const code = fieldValue(inspected, 'code');
  if (typeof code !== 'string' || code.length === 0 || code.length > MODE_LIMITS.keyCodeUnits
    || CONTROL_CHARS.test(code)) {
    return refuse(MODE_REASONS.INVALID_KEY_CODE, { action: null, field: 'code' });
  }
  const booleanFields = [
    'repeat', 'metaKey', 'ctrlKey', 'altKey', 'shiftKey', 'modifierOnly',
    'imeComposing', 'editableFocus', 'dialogOpen', 'panelOpen', 'paused',
    'hiddenPage', 'pageHide', 'focusLost', 'inputBlocked', 'remapInProgress',
  ];
  const flags = {};
  for (const name of booleanFields) {
    if (!inspected.descriptors.has(name)) {
      flags[name] = false;
      continue;
    }
    const value = fieldValue(inspected, name);
    if (typeof value !== 'boolean') {
      return refuse(MODE_REASONS.INVALID_FIELD, { action: null, field: name });
    }
    flags[name] = value;
  }
  let bindings = PROPOSED_MODE_BINDINGS;
  if (inspected.descriptors.has('bindings')) {
    const checked = validateModeBindings(fieldValue(inspected, 'bindings'));
    if (!checked.ok) return refuse(checked.reason, { action: null, field: checked.field });
    bindings = checked.bindings;
  }
  if (flags.paused || flags.hiddenPage || flags.pageHide) {
    const reason = flags.paused
      ? MODE_REASONS.PAUSED
      : flags.pageHide ? MODE_REASONS.PAGE_HIDE : MODE_REASONS.PAGE_HIDDEN;
    return refuse(reason, { action: null });
  }
  if (flags.focusLost) return refuse(MODE_REASONS.FOCUS_LOST, { action: null });
  if (flags.dialogOpen) return refuse(MODE_REASONS.DIALOG_OPEN, { action: null });
  if (flags.panelOpen) return refuse(MODE_REASONS.PANEL_OPEN, { action: null });
  if (flags.editableFocus) return refuse(MODE_REASONS.EDITABLE_FOCUS, { action: null });
  if (flags.imeComposing) return refuse(MODE_REASONS.IME_COMPOSING, { action: null });
  if (flags.repeat) return refuse(MODE_REASONS.REPEAT_IGNORED, { action: null });
  if (flags.metaKey || flags.ctrlKey || flags.altKey) {
    return refuse(MODE_REASONS.MODIFIER_SHORTCUT_REJECTED, { action: null });
  }
  if (flags.modifierOnly) return refuse(MODE_REASONS.MODIFIER_ONLY, { action: null });
  if (flags.remapInProgress) return refuse(MODE_REASONS.REMAP_IN_PROGRESS, { action: null });
  if (flags.inputBlocked) return refuse(MODE_REASONS.INPUT_BLOCKED, { action: null });
  const action = resolveModeAction(code, bindings);
  return freezeOutcome({ ok: true, action, reason: null });
}

/* -------------------------------------------------------------------------- */
/* Deterministic segment identity and record builders                         */
/* -------------------------------------------------------------------------- */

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

function createSegmentId(identity, sequence) {
  const canonical = [
    identity.sessionId,
    String(identity.worldEpoch),
    String(identity.learningEpoch),
    identity.vehicleId,
    String(identity.incarnation),
    identity.mode,
    String(identity.openTick),
  ].join('\u0000');
  return `seg-v1:${sequence.toString(36)}:${fnv1a64Hex(canonical)}`;
}

function copySegment(segment) {
  if (segment === null || segment === undefined) return null;
  return deepFreeze({
    version: segment.version,
    segmentId: segment.segmentId,
    sessionId: segment.sessionId,
    worldEpoch: segment.worldEpoch,
    learningEpoch: segment.learningEpoch,
    vehicleId: segment.vehicleId,
    incarnation: segment.incarnation,
    classId: segment.classId,
    playerId: segment.playerId,
    profileId: segment.profileId,
    baseVersionId: segment.baseVersionId,
    mode: segment.mode,
    learningEligible: segment.learningEligible,
    hostLearningEligible: segment.hostLearningEligible,
    state: segment.state,
    openTick: segment.openTick,
    closeTick: segment.closeTick,
    closeReason: segment.closeReason,
  });
}

function copyHost(host) {
  return deepFreeze({
    paused: host.paused,
    focusLost: host.focusLost,
    hiddenPage: host.hiddenPage,
    pageHide: host.pageHide,
    editableFocus: host.editableFocus,
    dialogOpen: host.dialogOpen,
    panelOpen: host.panelOpen,
    imeComposing: host.imeComposing,
    modifierOnly: host.modifierOnly,
    inputBlocked: host.inputBlocked,
    remapInProgress: host.remapInProgress,
  });
}

function copyFault(fault) {
  if (!fault) return null;
  return deepFreeze({
    code: fault.code,
    message: fault.message,
    tick: fault.tick,
    seat: fault.seat,
    requiresHostPause: fault.requiresHostPause === true,
  });
}

/* -------------------------------------------------------------------------- */
/* Request / vehicle / option validation                                      */
/* -------------------------------------------------------------------------- */

function makeConfigError(message, reason, Type = TypeError) {
  const error = new Type(`${message} (${reason})`);
  error.reason = reason;
  return error;
}

function validateVehicleDescriptor(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return inspected;
  const unknown = rejectUnknownFields(inspected, VEHICLE_FIELDS);
  if (unknown) return unknown;
  if (!inspected.descriptors.has('vehicleId')) {
    return refuse(MODE_REASONS.MISSING_FIELD, { field: 'vehicleId' });
  }
  const vehicleId = fieldValue(inspected, 'vehicleId');
  if (!isBoundedId(vehicleId)) {
    return refuse(MODE_REASONS.INVALID_VEHICLE_ID, { field: 'vehicleId' });
  }
  let incarnation = 0;
  if (inspected.descriptors.has('incarnation')) {
    incarnation = fieldValue(inspected, 'incarnation');
    if (!isNonNegativeSafeInteger(incarnation)) {
      return refuse(MODE_REASONS.INVALID_INCARNATION, { field: 'incarnation' });
    }
  }
  const identity = {};
  for (const name of ['classId', 'playerId', 'profileId', 'baseVersionId']) {
    let value = null;
    if (inspected.descriptors.has(name)) {
      value = fieldValue(inspected, name);
      if (!isNullableBoundedId(value)) {
        return refuse(MODE_REASONS.INVALID_IDENTITY, { field: name });
      }
    }
    identity[name] = value;
  }
  return allow({
    vehicle: Object.freeze({
      vehicleId,
      incarnation,
      classId: identity.classId,
      playerId: identity.playerId,
      profileId: identity.profileId,
      baseVersionId: identity.baseVersionId,
    }),
  });
}

function validateRequest(raw, context, expectedTick, vehicles) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return inspected;
  const unknown = rejectUnknownFields(inspected, REQUEST_FIELDS);
  if (unknown) return unknown;
  const missing = requireFields(inspected, ['tick', 'vehicleId', 'action']);
  if (missing) return missing;

  const tick = fieldValue(inspected, 'tick');
  if (!isNonNegativeSafeInteger(tick)) {
    return refuse(MODE_REASONS.INVALID_TICK, { field: 'tick' });
  }
  const vehicleId = fieldValue(inspected, 'vehicleId');
  if (!isBoundedId(vehicleId)) {
    return refuse(MODE_REASONS.INVALID_VEHICLE_ID, { field: 'vehicleId' });
  }
  const action = fieldValue(inspected, 'action');
  if (typeof action !== 'string' || !MODE_ACTIONS.includes(action)) {
    return refuse(MODE_REASONS.INVALID_ACTION, {
      field: 'action',
      action: typeof action === 'string' ? action : null,
    });
  }

  if (inspected.descriptors.has('sessionId')) {
    const value = fieldValue(inspected, 'sessionId');
    if (!isBoundedId(value)) return refuse(MODE_REASONS.INVALID_FIELD, { field: 'sessionId' });
    if (value !== context.sessionId) return refuse(MODE_REASONS.FOREIGN_SESSION, { field: 'sessionId' });
  }
  if (inspected.descriptors.has('worldEpoch')) {
    const value = fieldValue(inspected, 'worldEpoch');
    if (!isNonNegativeSafeInteger(value)) return refuse(MODE_REASONS.INVALID_FIELD, { field: 'worldEpoch' });
    if (value !== context.worldEpoch) return refuse(MODE_REASONS.FOREIGN_WORLD_EPOCH, { field: 'worldEpoch' });
  }
  if (inspected.descriptors.has('learningEpoch')) {
    const value = fieldValue(inspected, 'learningEpoch');
    if (!isNonNegativeSafeInteger(value)) return refuse(MODE_REASONS.INVALID_FIELD, { field: 'learningEpoch' });
    if (value !== context.learningEpoch) return refuse(MODE_REASONS.FOREIGN_LEARNING_EPOCH, { field: 'learningEpoch' });
  }
  let incarnation = null;
  if (inspected.descriptors.has('incarnation')) {
    incarnation = fieldValue(inspected, 'incarnation');
    if (!isNonNegativeSafeInteger(incarnation)) {
      return refuse(MODE_REASONS.INVALID_INCARNATION, { field: 'incarnation' });
    }
  }

  if (tick !== expectedTick) {
    return refuse(MODE_REASONS.TICK_NOT_NEXT, {
      field: 'tick',
      tick,
      expectedTick,
      vehicleId,
      action,
    });
  }
  const vehicle = vehicles.get(vehicleId);
  if (!vehicle) {
    return refuse(MODE_REASONS.UNKNOWN_VEHICLE, { field: 'vehicleId', vehicleId, action });
  }
  if (incarnation !== null && incarnation !== vehicle.incarnation) {
    return refuse(MODE_REASONS.STALE_INCARNATION, {
      field: 'incarnation',
      vehicleId,
      action,
    });
  }
  return allow({
    request: Object.freeze({ tick, vehicleId, action, incarnation: vehicle.incarnation }),
  });
}

function validateVehicleChange(raw, context, expectedTick, vehicles) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return inspected;
  const unknown = rejectUnknownFields(inspected, VEHICLE_CHANGE_FIELDS);
  if (unknown) return unknown;
  const missing = requireFields(inspected, ['tick', 'vehicleId']);
  if (missing) return missing;
  const tick = fieldValue(inspected, 'tick');
  if (!isNonNegativeSafeInteger(tick)) {
    return refuse(MODE_REASONS.INVALID_TICK, { field: 'tick' });
  }
  const vehicleId = fieldValue(inspected, 'vehicleId');
  if (!isBoundedId(vehicleId)) {
    return refuse(MODE_REASONS.INVALID_VEHICLE_ID, { field: 'vehicleId' });
  }
  if (inspected.descriptors.has('sessionId')) {
    const value = fieldValue(inspected, 'sessionId');
    if (!isBoundedId(value)) return refuse(MODE_REASONS.INVALID_FIELD, { field: 'sessionId' });
    if (value !== context.sessionId) return refuse(MODE_REASONS.FOREIGN_SESSION, { field: 'sessionId' });
  }
  if (inspected.descriptors.has('worldEpoch')) {
    const value = fieldValue(inspected, 'worldEpoch');
    if (!isNonNegativeSafeInteger(value)) return refuse(MODE_REASONS.INVALID_FIELD, { field: 'worldEpoch' });
    if (value !== context.worldEpoch) return refuse(MODE_REASONS.FOREIGN_WORLD_EPOCH, { field: 'worldEpoch' });
  }
  if (inspected.descriptors.has('learningEpoch')) {
    const value = fieldValue(inspected, 'learningEpoch');
    if (!isNonNegativeSafeInteger(value)) return refuse(MODE_REASONS.INVALID_FIELD, { field: 'learningEpoch' });
    if (value !== context.learningEpoch) return refuse(MODE_REASONS.FOREIGN_LEARNING_EPOCH, { field: 'learningEpoch' });
  }
  let incarnation = null;
  if (inspected.descriptors.has('incarnation')) {
    incarnation = fieldValue(inspected, 'incarnation');
    if (!isNonNegativeSafeInteger(incarnation)) {
      return refuse(MODE_REASONS.INVALID_INCARNATION, { field: 'incarnation' });
    }
  }
  if (tick !== expectedTick) {
    return refuse(MODE_REASONS.TICK_NOT_NEXT, { field: 'tick', tick, expectedTick, vehicleId });
  }
  const vehicle = vehicles.get(vehicleId);
  if (!vehicle) return refuse(MODE_REASONS.UNKNOWN_VEHICLE, { field: 'vehicleId', vehicleId });
  if (incarnation !== null && incarnation !== vehicle.incarnation) {
    return refuse(MODE_REASONS.STALE_INCARNATION, { field: 'incarnation', vehicleId });
  }
  return allow({
    vehicleChange: Object.freeze({ tick, vehicleId, incarnation: vehicle.incarnation }),
  });
}

/* -------------------------------------------------------------------------- */
/* Control authority controller                                               */
/* -------------------------------------------------------------------------- */

/**
 * Create the pure control authority / mode controller.
 *
 * Options: `sessionId`, `worldEpoch` (0), `learningEpoch` (0), `startTick` (0),
 * `vehicles` (descriptors), `bus` (optional validated event bus), `bindings`
 * (optional remappable actions), `reservedKeys` (extra protected keys),
 * `maxVehicles` (<=110), `maxRequests` (<=110), `keyboardClear(payload)` and
 * `controllerActuate(payload)` optional host ports. Construction validates
 * options and throws TypeError/RangeError on malformed configuration; runtime
 * operations return frozen outcomes with closed `MODE_REASONS` codes.
 */
export function createControlAuthority(options = {}) {
  const inspectedOptions = inspectPlainRecord(options);
  if (!inspectedOptions.ok) {
    throw makeConfigError('createControlAuthority options must be a plain object', inspectedOptions.reason, TypeError);
  }
  const allowedOptionKeys = new Set([
    'sessionId', 'worldEpoch', 'learningEpoch', 'startTick', 'vehicles', 'bus',
    'bindings', 'reservedKeys', 'maxVehicles', 'maxRequests', 'keyboardClear',
    'controllerActuate',
  ]);
  for (const name of inspectedOptions.names) {
    if (!allowedOptionKeys.has(name)) {
      throw makeConfigError(`unknown control authority option "${name}"`, MODE_REASONS.UNKNOWN_FIELD, TypeError);
    }
  }

  const bus = inspectedOptions.descriptors.has('bus') ? fieldValue(inspectedOptions, 'bus') : null;
  if (bus !== null) {
    const busOk = bus !== null && typeof bus === 'object'
      && typeof bus.setTick === 'function'
      && typeof bus.publish === 'function'
      && typeof bus.registerEntity === 'function'
      && typeof bus.defineEventType === 'function'
      && typeof bus.hasEventType === 'function'
      && typeof bus.sessionId === 'string'
      && isNonNegativeSafeInteger(bus.worldEpoch)
      && isNonNegativeSafeInteger(bus.learningEpoch);
    if (!busOk) {
      throw makeConfigError('bus must be an event bus created by createEventBus', MODE_REASONS.INVALID_OPTIONS, TypeError);
    }
  }

  let sessionId;
  if (inspectedOptions.descriptors.has('sessionId')) {
    sessionId = fieldValue(inspectedOptions, 'sessionId');
    if (!isBoundedId(sessionId)) {
      throw makeConfigError('sessionId must be a bounded non-empty identifier', MODE_REASONS.INVALID_IDENTITY, TypeError);
    }
  } else if (bus) {
    sessionId = bus.sessionId;
  } else {
    throw makeConfigError('sessionId is required', MODE_REASONS.MISSING_FIELD, TypeError);
  }
  if (bus && sessionId !== bus.sessionId) {
    throw makeConfigError('sessionId must match the event bus session', MODE_REASONS.FOREIGN_SESSION, RangeError);
  }
  let worldEpoch = 0;
  if (inspectedOptions.descriptors.has('worldEpoch')) {
    worldEpoch = fieldValue(inspectedOptions, 'worldEpoch');
    if (!isNonNegativeSafeInteger(worldEpoch)) {
      throw makeConfigError('worldEpoch must be a non-negative safe integer', MODE_REASONS.INVALID_FIELD, RangeError);
    }
  } else if (bus) {
    worldEpoch = bus.worldEpoch;
  }
  if (bus && worldEpoch !== bus.worldEpoch) {
    throw makeConfigError('worldEpoch must match the event bus epoch', MODE_REASONS.FOREIGN_WORLD_EPOCH, RangeError);
  }
  let learningEpoch = 0;
  if (inspectedOptions.descriptors.has('learningEpoch')) {
    learningEpoch = fieldValue(inspectedOptions, 'learningEpoch');
    if (!isNonNegativeSafeInteger(learningEpoch)) {
      throw makeConfigError('learningEpoch must be a non-negative safe integer', MODE_REASONS.INVALID_FIELD, RangeError);
    }
  } else if (bus) {
    learningEpoch = bus.learningEpoch;
  }
  if (bus && learningEpoch !== bus.learningEpoch) {
    throw makeConfigError('learningEpoch must match the event bus epoch', MODE_REASONS.FOREIGN_LEARNING_EPOCH, RangeError);
  }
  let startTick = 0;
  if (inspectedOptions.descriptors.has('startTick')) {
    startTick = fieldValue(inspectedOptions, 'startTick');
    if (!isNonNegativeSafeInteger(startTick)) {
      throw makeConfigError('startTick must be a non-negative safe integer', MODE_REASONS.INVALID_TICK, RangeError);
    }
  }
  const maxVehicles = inspectedOptions.descriptors.has('maxVehicles')
    ? fieldValue(inspectedOptions, 'maxVehicles')
    : MODE_LIMITS.maxVehicles;
  if (!Number.isSafeInteger(maxVehicles) || maxVehicles < 1 || maxVehicles > MODE_LIMITS.maxVehicles) {
    throw makeConfigError(`maxVehicles must be an integer in 1..${MODE_LIMITS.maxVehicles}`, MODE_REASONS.INVALID_OPTIONS, RangeError);
  }
  const maxRequests = inspectedOptions.descriptors.has('maxRequests')
    ? fieldValue(inspectedOptions, 'maxRequests')
    : MODE_LIMITS.maxRequests;
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > MODE_LIMITS.maxRequests) {
    throw makeConfigError(`maxRequests must be an integer in 1..${MODE_LIMITS.maxRequests}`, MODE_REASONS.INVALID_OPTIONS, RangeError);
  }
  let keyboardClear = null;
  if (inspectedOptions.descriptors.has('keyboardClear')) {
    keyboardClear = fieldValue(inspectedOptions, 'keyboardClear');
    if (keyboardClear !== null && typeof keyboardClear !== 'function') {
      throw makeConfigError('keyboardClear must be a function or null', MODE_REASONS.INVALID_OPTIONS, TypeError);
    }
  }
  let controllerActuate = null;
  if (inspectedOptions.descriptors.has('controllerActuate')) {
    controllerActuate = fieldValue(inspectedOptions, 'controllerActuate');
    if (controllerActuate !== null && typeof controllerActuate !== 'function') {
      throw makeConfigError('controllerActuate must be a function or null', MODE_REASONS.INVALID_OPTIONS, TypeError);
    }
  }

  const extraReserved = [];
  if (inspectedOptions.descriptors.has('reservedKeys')) {
    const reservedList = validateKeyList(fieldValue(inspectedOptions, 'reservedKeys'), 'reservedKeys');
    if (!reservedList.ok) {
      throw makeConfigError('reservedKeys are invalid', reservedList.reason, TypeError);
    }
    for (const key of reservedList.keys) extraReserved.push(key);
  }
  let bindings = PROPOSED_MODE_BINDINGS;
  if (inspectedOptions.descriptors.has('bindings')) {
    const checked = validateModeBindings(fieldValue(inspectedOptions, 'bindings'), {
      reservedKeys: extraReserved,
      requireAll: true,
    });
    if (!checked.ok) {
      throw makeConfigError('bindings are invalid', checked.reason, TypeError);
    }
    bindings = checked.bindings;
  } else {
    const checked = validateModeBindings(PROPOSED_MODE_BINDINGS, {
      reservedKeys: extraReserved,
      requireAll: true,
    });
    if (!checked.ok) {
      throw makeConfigError('default bindings collide with reserved keys', checked.reason, TypeError);
    }
    bindings = checked.bindings;
  }

  if (bus && !bus.hasEventType(MODE_EVENT_TYPE)) {
    bus.defineEventType(MODE_EVENT_TYPE, MODE_EVENT_SCHEMA);
  }

  const context = { sessionId, worldEpoch, learningEpoch };
  const vehicles = new Map();
  const host = {
    paused: false,
    focusLost: false,
    hiddenPage: false,
    pageHide: false,
    editableFocus: false,
    dialogOpen: false,
    panelOpen: false,
    imeComposing: false,
    modifierOnly: false,
    inputBlocked: false,
    remapInProgress: false,
  };
  const pendingIntents = [];
  let pendingVehicleChange = null;
  let currentTick = null;
  let selectedVehicleId = null;
  let activeVehicleId = null;
  let currentFilter = null;
  let filterSerial = 0;
  let segmentSerial = 0;
  let eventSerial = 0;
  let revision = 0;
  let disposed = false;
  let faultState = null;

  const counters = {
    acceptedSteps: 0,
    refusedSteps: 0,
    batchesRefused: 0,
    transitionsApplied: 0,
    segmentsOpened: 0,
    segmentsClosed: 0,
    intentsQueued: 0,
    intentsCleared: 0,
    keyboardClearCalls: 0,
    keyboardClearFaults: 0,
    actuationCalls: 0,
    actuationFaults: 0,
    eventsPublished: 0,
    eventFaults: 0,
  };

  function nextTickValue() {
    return currentTick === null ? startTick : currentTick + 1;
  }

  function seatSnapshot() {
    if (currentFilter === null) return null;
    const vehicle = vehicles.get(currentFilter.vehicleId);
    if (!vehicle) return null;
    return deepFreeze({
      kind: SEAT_KINDS.PLAYER,
      vehicleId: vehicle.vehicleId,
      incarnation: vehicle.incarnation,
      mode: vehicle.mode,
      filterId: currentFilter.filterId,
      generation: currentFilter.generation,
      segmentId: vehicle.openSegment ? vehicle.openSegment.segmentId : null,
    });
  }

  function inputFilterSnapshot() {
    if (currentFilter === null) return null;
    return Object.freeze({
      filterId: currentFilter.filterId,
      vehicleId: currentFilter.vehicleId,
      generation: currentFilter.generation,
    });
  }

  function vehicleSnapshot(vehicle) {
    return deepFreeze({
      vehicleId: vehicle.vehicleId,
      incarnation: vehicle.incarnation,
      classId: vehicle.classId,
      playerId: vehicle.playerId,
      profileId: vehicle.profileId,
      baseVersionId: vehicle.baseVersionId,
      mode: vehicle.mode,
      seatKind: seatKindForMode(vehicle.mode),
      hostLearningEligible: vehicle.hostLearningEligible,
      filterId: currentFilter && currentFilter.vehicleId === vehicle.vehicleId
        ? currentFilter.filterId
        : null,
      openSegment: vehicle.openSegment ? copySegment(vehicle.openSegment) : null,
    });
  }

  function listVehiclesSnapshot() {
    const out = [];
    const ids = [...vehicles.keys()].sort(compareCodeUnits);
    for (const id of ids) out.push(vehicleSnapshot(vehicles.get(id)));
    return Object.freeze(out);
  }

  function openSegmentsSnapshot() {
    const out = [];
    const ids = [...vehicles.keys()].sort(compareCodeUnits);
    for (const id of ids) {
      const segment = vehicles.get(id).openSegment;
      if (segment) out.push(copySegment(segment));
    }
    return Object.freeze(out);
  }

  function makeOpenSegment(vehicle, mode, learningEligible, tick, sequence) {
    const segmentId = createSegmentId({
      sessionId,
      worldEpoch,
      learningEpoch,
      vehicleId: vehicle.vehicleId,
      incarnation: vehicle.incarnation,
      mode,
      openTick: tick,
    }, sequence);
    return deepFreeze({
      version: MODES_SCHEMA_VERSION,
      segmentId,
      sessionId,
      worldEpoch,
      learningEpoch,
      vehicleId: vehicle.vehicleId,
      incarnation: vehicle.incarnation,
      classId: vehicle.classId,
      playerId: vehicle.playerId,
      profileId: vehicle.profileId,
      baseVersionId: vehicle.baseVersionId,
      mode,
      learningEligible: mode === CONTROL_MODE.LEARNING && learningEligible === true,
      hostLearningEligible: mode === CONTROL_MODE.LEARNING && vehicle.hostLearningEligible === true,
      state: SEGMENT_STATES.OPEN,
      openTick: tick,
      closeTick: null,
      closeReason: null,
    });
  }

  function makeClosedSegment(segment, tick, reason) {
    return deepFreeze({
      version: segment.version,
      segmentId: segment.segmentId,
      sessionId: segment.sessionId,
      worldEpoch: segment.worldEpoch,
      learningEpoch: segment.learningEpoch,
      vehicleId: segment.vehicleId,
      incarnation: segment.incarnation,
      classId: segment.classId,
      playerId: segment.playerId,
      profileId: segment.profileId,
      baseVersionId: segment.baseVersionId,
      mode: segment.mode,
      learningEligible: segment.learningEligible,
      hostLearningEligible: segment.hostLearningEligible,
      state: SEGMENT_STATES.CLOSED,
      openTick: segment.openTick,
      closeTick: tick,
      closeReason: reason,
    });
  }

  function transitionBlockReason() {
    if (host.paused) return MODE_REASONS.PAUSED;
    if (host.pageHide) return MODE_REASONS.PAGE_HIDE;
    if (host.hiddenPage) return MODE_REASONS.PAGE_HIDDEN;
    if (host.focusLost) return MODE_REASONS.FOCUS_LOST;
    if (host.dialogOpen) return MODE_REASONS.DIALOG_OPEN;
    if (host.panelOpen) return MODE_REASONS.PANEL_OPEN;
    if (host.editableFocus) return MODE_REASONS.EDITABLE_FOCUS;
    if (host.imeComposing) return MODE_REASONS.IME_COMPOSING;
    if (host.modifierOnly) return MODE_REASONS.MODIFIER_ONLY;
    if (host.remapInProgress) return MODE_REASONS.REMAP_IN_PROGRESS;
    if (host.inputBlocked) return MODE_REASONS.INPUT_BLOCKED;
    return null;
  }

  function suspensionReason() {
    if (host.paused) return MODE_REASONS.PAUSED;
    if (host.pageHide) return MODE_REASONS.PAGE_HIDE;
    if (host.hiddenPage) return MODE_REASONS.PAGE_HIDDEN;
    return null;
  }

  const HOST_CLEAR_MAP = Object.freeze({
    paused: { clear: INPUT_CLEAR_REASONS.PAUSE, priority: 1 },
    pageHide: { clear: INPUT_CLEAR_REASONS.PAGE_HIDE, priority: 2 },
    hiddenPage: { clear: INPUT_CLEAR_REASONS.PAGE_HIDDEN, priority: 3 },
    focusLost: { clear: INPUT_CLEAR_REASONS.FOCUS_LOST, priority: 4 },
    dialogOpen: { clear: INPUT_CLEAR_REASONS.DIALOG, priority: 5 },
    panelOpen: { clear: INPUT_CLEAR_REASONS.DIALOG, priority: 5 },
    editableFocus: { clear: INPUT_CLEAR_REASONS.BLOCKED, priority: 6 },
    imeComposing: { clear: INPUT_CLEAR_REASONS.IME, priority: 7 },
    modifierOnly: { clear: INPUT_CLEAR_REASONS.BLOCKED, priority: 8 },
    inputBlocked: { clear: INPUT_CLEAR_REASONS.BLOCKED, priority: 9 },
    remapInProgress: { clear: INPUT_CLEAR_REASONS.REMAP, priority: 10 },
  });

  function consumePendingState() {
    pendingIntents.length = 0;
    pendingVehicleChange = null;
  }

  function clearPendingState() {
    const removed = pendingIntents.length + (pendingVehicleChange ? 1 : 0);
    consumePendingState();
    if (removed > 0) counters.intentsCleared += removed;
    return removed;
  }

  function invokeKeyboardClear(reason, clearAddress = null) {
    if (!keyboardClear) return null;
    counters.keyboardClearCalls += 1;
    const payload = deepFreeze({
      reason,
      tick: currentTick,
      seat: clearAddress && clearAddress.seat !== undefined ? clearAddress.seat : seatSnapshot(),
      filterId: clearAddress && clearAddress.filterId !== undefined
        ? clearAddress.filterId
        : (currentFilter ? currentFilter.filterId : null),
    });
    try {
      const result = keyboardClear(payload);
      if (result && typeof result === 'object' && result.ok === false) {
        return {
          code: MODE_REASONS.KEYBOARD_CLEAR_FAULT,
          message: 'keyboardClear returned failure',
          tick: currentTick,
          seat: seatSnapshot(),
          requiresHostPause: true,
        };
      }
      return null;
    } catch (error) {
      let message = 'keyboardClear failed';
      try {
        if (error && typeof error.message === 'string') message = error.message.slice(0, 256);
        else message = String(error).slice(0, 256);
      } catch {
        message = 'keyboardClear failed';
      }
      return {
        code: MODE_REASONS.KEYBOARD_CLEAR_FAULT,
        message,
        tick: currentTick,
        seat: seatSnapshot(),
        requiresHostPause: true,
      };
    }
  }

  function recordClearFault(fault) {
    counters.keyboardClearFaults += 1;
    faultState = deepFreeze({
      code: fault.code,
      message: fault.message,
      tick: fault.tick,
      seat: fault.seat,
      requiresHostPause: true,
    });
    return faultState;
  }

  function registerVehicleInternal(raw) {
    if (disposed) return refuse(MODE_REASONS.DISPOSED);
    const checked = validateVehicleDescriptor(raw);
    if (!checked.ok) return checked;
    const descriptor = checked.vehicle;
    if (vehicles.has(descriptor.vehicleId)) {
      return refuse(MODE_REASONS.DUPLICATE_VEHICLE_ID, { vehicleId: descriptor.vehicleId });
    }
    if (vehicles.size >= maxVehicles) {
      return refuse(MODE_REASONS.VEHICLE_LIMIT, { vehicleId: descriptor.vehicleId });
    }
    if (bus) {
      const registration = bus.registerEntity(descriptor.vehicleId);
      if (!registration || registration.ok === false) {
        return refuse(MODE_REASONS.EVENT_REGISTRATION_FAILED, {
          vehicleId: descriptor.vehicleId,
          detail: registration && registration.reason ? registration.reason : MODE_REASONS.EVENT_REGISTRATION_FAILED,
        });
      }
    }
    const vehicle = {
      vehicleId: descriptor.vehicleId,
      incarnation: descriptor.incarnation,
      classId: descriptor.classId,
      playerId: descriptor.playerId,
      profileId: descriptor.profileId,
      baseVersionId: descriptor.baseVersionId,
      mode: CONTROL_MODE.AUTO,
      hostLearningEligible: false,
      openSegment: null,
    };
    vehicles.set(vehicle.vehicleId, vehicle);
    return allow({ vehicle: vehicleSnapshot(vehicle) });
  }

  if (inspectedOptions.descriptors.has('vehicles')) {
    const initial = fieldValue(inspectedOptions, 'vehicles');
    if (!Array.isArray(initial)) {
      throw makeConfigError('vehicles must be an array', MODE_REASONS.INVALID_OPTIONS, TypeError);
    }
    if (initial.length > maxVehicles) {
      throw makeConfigError('initial vehicles exceed the vehicle limit', MODE_REASONS.VEHICLE_LIMIT, RangeError);
    }
    for (let index = 0; index < initial.length; index += 1) {
      const result = registerVehicleInternal(initial[index]);
      if (!result.ok) {
        throw makeConfigError(`invalid initial vehicle at index ${index}`, result.reason, TypeError);
      }
    }
  }

  function stepRefusal(reason, extras = {}) {
    return deepFreeze({
      ok: false,
      stepAccepted: extras.stepAccepted === true,
      batchAccepted: false,
      tick: extras.tick === undefined ? currentTick : extras.tick,
      expectedTick: extras.expectedTick === undefined ? nextTickValue() : extras.expectedTick,
      reason,
      field: extras.field === undefined ? null : extras.field,
      vehicleId: extras.vehicleId === undefined ? null : extras.vehicleId,
      action: extras.action === undefined ? null : extras.action,
      acceptedTick: null,
      transitions: Object.freeze([]),
      openedSegments: Object.freeze([]),
      closedSegments: Object.freeze([]),
      seat: seatSnapshot(),
      revision,
      eventFaults: 0,
      eventsPublished: 0,
      requiresHostPause: false,
      fault: null,
    });
  }

  function refuseBatchAtTick(tick, reason, extras = {}) {
    counters.refusedSteps += 1;
    counters.batchesRefused += 1;
    clearPendingState();
    currentTick = tick;
    return deepFreeze({
      ok: false,
      stepAccepted: true,
      batchAccepted: false,
      tick,
      expectedTick: tick + 1,
      reason,
      field: extras.field === undefined ? null : extras.field,
      vehicleId: extras.vehicleId === undefined ? null : extras.vehicleId,
      action: extras.action === undefined ? null : extras.action,
      acceptedTick: null,
      transitions: Object.freeze([]),
      openedSegments: Object.freeze([]),
      closedSegments: Object.freeze([]),
      seat: seatSnapshot(),
      revision,
      eventFaults: 0,
      eventsPublished: 0,
      requiresHostPause: false,
      fault: null,
    });
  }

  function planBatch(tick, requests, vehicleChange) {
    const sortedRequests = [...requests].sort((a, b) => compareCodeUnits(a.vehicleId, b.vehicleId));
    const seen = new Set();
    for (const request of sortedRequests) {
      if (seen.has(request.vehicleId)) {
        return refuse(MODE_REASONS.DUPLICATE_REQUEST, {
          vehicleId: request.vehicleId,
          action: request.action,
        });
      }
      seen.add(request.vehicleId);
    }

    const oldHolder = currentFilter ? currentFilter.vehicleId : null;
    const finalModes = new Map();
    let switchOp = null;
    let activeTarget = activeVehicleId;

    if (vehicleChange) {
      activeTarget = vehicleChange.vehicleId;
      if (oldHolder !== null && vehicleChange.vehicleId !== oldHolder) {
        if (seen.has(oldHolder)) {
          return refuse(MODE_REASONS.DUPLICATE_REQUEST, {
            vehicleId: oldHolder,
            action: VEHICLE_SWITCH_ACTION,
          });
        }
        const oldVehicle = vehicles.get(oldHolder);
        if (!oldVehicle || oldVehicle.mode === CONTROL_MODE.AUTO) {
          return refuse(MODE_REASONS.INVALID_TRANSITION, {
            vehicleId: oldHolder,
            action: VEHICLE_SWITCH_ACTION,
          });
        }
        if (!oldVehicle.openSegment) {
          return refuse(MODE_REASONS.MISSING_CLOSED_SEGMENT, {
            vehicleId: oldHolder,
            action: VEHICLE_SWITCH_ACTION,
          });
        }
        if (oldVehicle.openSegment.mode !== oldVehicle.mode) {
          return refuse(MODE_REASONS.WRONG_CLOSED_SEGMENT, {
            vehicleId: oldHolder,
            action: VEHICLE_SWITCH_ACTION,
          });
        }
        finalModes.set(oldHolder, CONTROL_MODE.AUTO);
        switchOp = {
          action: VEHICLE_SWITCH_ACTION,
          vehicleId: oldHolder,
          incarnation: oldVehicle.incarnation,
          fromMode: oldVehicle.mode,
          toMode: CONTROL_MODE.AUTO,
          targetVehicleId: vehicleChange.vehicleId,
          closedSegment: makeClosedSegment(oldVehicle.openSegment, tick, SEGMENT_CLOSE_REASONS.VEHICLE_SWITCH),
          openedSegment: null,
        };
      }
    }

    const resolved = [];
    for (const request of sortedRequests) {
      const vehicle = vehicles.get(request.vehicleId);
      const currentMode = finalModes.has(vehicle.vehicleId)
        ? finalModes.get(vehicle.vehicleId)
        : vehicle.mode;
      const spec = resolveTransition(currentMode, request.action);
      if (!spec) {
        return refuse(MODE_REASONS.INVALID_TRANSITION, {
          vehicleId: request.vehicleId,
          action: request.action,
          field: 'action',
        });
      }
      finalModes.set(vehicle.vehicleId, spec.to);
      resolved.push({ request, vehicle, spec, fromMode: currentMode });
    }

    let nonAutoCount = 0;
    let nonAutoVehicleId = null;
    let requestClaimCount = 0;
    for (const vehicle of vehicles.values()) {
      const finalMode = finalModes.has(vehicle.vehicleId)
        ? finalModes.get(vehicle.vehicleId)
        : vehicle.mode;
      if (finalMode !== CONTROL_MODE.AUTO) {
        nonAutoCount += 1;
        nonAutoVehicleId = vehicle.vehicleId;
      }
    }
    for (const entry of resolved) {
      if (entry.spec.to !== CONTROL_MODE.AUTO) requestClaimCount += 1;
    }
    if (nonAutoCount > 1) {
      const firstClaim = resolved.find((entry) => entry.spec.to !== CONTROL_MODE.AUTO);
      if (requestClaimCount > 1) {
        return refuse(MODE_REASONS.CONTRADICTORY_CLAIMS, {
          vehicleId: firstClaim ? firstClaim.vehicle.vehicleId : null,
          action: firstClaim ? firstClaim.request.action : null,
        });
      }
      return refuse(MODE_REASONS.MULTIPLE_PLAYER_SEATS, {
        vehicleId: firstClaim ? firstClaim.vehicle.vehicleId : null,
        action: firstClaim ? firstClaim.request.action : null,
      });
    }
    const finalHolder = nonAutoCount === 1 ? nonAutoVehicleId : null;
    if (!vehicleChange && finalHolder !== null) activeTarget = finalHolder;

    let nextSegmentSerial = segmentSerial;
    const ops = [];
    if (switchOp) {
      ops.push({
        action: switchOp.action,
        vehicleId: switchOp.vehicleId,
        incarnation: switchOp.incarnation,
        fromMode: switchOp.fromMode,
        toMode: switchOp.toMode,
        targetVehicleId: switchOp.targetVehicleId,
        closedSegment: switchOp.closedSegment,
        openedSegment: null,
      });
    }
    for (const entry of resolved) {
      const { request, vehicle, spec, fromMode } = entry;
      let closedSegment = null;
      if (spec.closeReason !== null) {
        if (!vehicle.openSegment) {
          return refuse(MODE_REASONS.MISSING_CLOSED_SEGMENT, {
            vehicleId: vehicle.vehicleId,
            action: request.action,
          });
        }
        if (vehicle.openSegment.mode !== vehicle.mode) {
          return refuse(MODE_REASONS.WRONG_CLOSED_SEGMENT, {
            vehicleId: vehicle.vehicleId,
            action: request.action,
          });
        }
        closedSegment = makeClosedSegment(vehicle.openSegment, tick, spec.closeReason);
      }
      let openedSegment = null;
      if (spec.opensSegment) {
        nextSegmentSerial += 1;
        const eligible = spec.fromHost
          ? vehicle.hostLearningEligible === true
          : spec.learningEligible === true;
        openedSegment = makeOpenSegment(vehicle, spec.to, eligible, tick, nextSegmentSerial);
      }
      ops.push({
        action: request.action,
        vehicleId: vehicle.vehicleId,
        incarnation: vehicle.incarnation,
        fromMode,
        toMode: spec.to,
        targetVehicleId: null,
        closedSegment,
        openedSegment,
      });
    }

    let filterPlan;
    if (oldHolder === finalHolder) {
      filterPlan = {
        action: oldHolder === null ? 'none' : 'preserve',
        clearReason: null,
        newFilterId: null,
        newGeneration: null,
      };
    } else if (finalHolder === null) {
      filterPlan = {
        action: 'release',
        clearReason: oldHolder !== null ? INPUT_CLEAR_REASONS.SEAT_RELEASE : null,
        newFilterId: null,
        newGeneration: null,
      };
    } else {
      const nextFilterSerial = filterSerial + 1;
      filterPlan = {
        action: 'replace',
        clearReason: oldHolder !== null ? INPUT_CLEAR_REASONS.HANDOFF : null,
        newFilterId: `filter-v1:${nextFilterSerial}`,
        newGeneration: nextFilterSerial,
      };
    }

    return allow({
      plan: Object.freeze({
        tick,
        ops: deepFreeze(ops),
        nextSegmentSerial,
        filterPlan: deepFreeze(filterPlan),
        finalHolder,
        activeTarget,
      }),
    });
  }

  function publishEvents(ops, tick) {
    if (!bus || ops.length === 0) return { faults: 0, published: 0 };
    let published = 0;
    let faults = 0;
    const setResult = bus.setTick(tick);
    if (!setResult || setResult.ok === false) {
      counters.eventFaults += ops.length;
      return { faults: ops.length, published: 0 };
    }
    for (const op of ops) {
      eventSerial += 1;
      const eventId = `mode-evt-v1:${worldEpoch}:${learningEpoch}:${tick}:${eventSerial}`;
      const raw = {
        version: 1,
        eventId,
        type: MODE_EVENT_TYPE,
        tick,
        sessionId,
        worldEpoch,
        learningEpoch,
        entities: [op.vehicleId],
        payload: {
          vehicleId: op.vehicleId,
          action: op.action,
          fromMode: op.fromMode,
          toMode: op.toMode,
          closedSegmentId: op.closedSegment ? op.closedSegment.segmentId : null,
          openedSegmentId: op.openedSegment ? op.openedSegment.segmentId : null,
          learningEligible: op.openedSegment
            ? op.openedSegment.learningEligible
            : (op.closedSegment ? op.closedSegment.learningEligible : null),
        },
      };
      const result = bus.publish(raw);
      if (!result || result.ok === false) {
        faults += 1;
        counters.eventFaults += 1;
      } else {
        published += 1;
        counters.eventsPublished += 1;
      }
    }
    return { faults, published };
  }

  function applyPlan(plan) {
    const tick = plan.tick;
    const transitions = [];
    const openedSegments = [];
    const closedSegments = [];
    for (const op of plan.ops) {
      const vehicle = vehicles.get(op.vehicleId);
      if (op.action === VEHICLE_SWITCH_ACTION) {
        vehicle.mode = CONTROL_MODE.AUTO;
        vehicle.openSegment = null;
      } else {
        vehicle.mode = op.toMode;
        vehicle.openSegment = op.openedSegment ? copySegment(op.openedSegment) : null;
      }
      if (op.closedSegment) {
        counters.segmentsClosed += 1;
        closedSegments.push(copySegment(op.closedSegment));
      }
      if (op.openedSegment) {
        counters.segmentsOpened += 1;
        openedSegments.push(copySegment(op.openedSegment));
      }
      transitions.push(deepFreeze({
        action: op.action,
        vehicleId: op.vehicleId,
        incarnation: op.incarnation,
        fromMode: op.fromMode,
        toMode: op.toMode,
        targetVehicleId: op.targetVehicleId,
        acceptedTick: tick,
        closedSegment: op.closedSegment ? copySegment(op.closedSegment) : null,
        openedSegment: op.openedSegment ? copySegment(op.openedSegment) : null,
        seatVehicleId: plan.finalHolder,
      }));
    }
    if (plan.filterPlan.action === 'replace') {
      currentFilter = {
        filterId: plan.filterPlan.newFilterId,
        vehicleId: plan.finalHolder,
        generation: plan.filterPlan.newGeneration,
      };
      filterSerial = plan.filterPlan.newGeneration;
    } else if (plan.filterPlan.action === 'release') {
      currentFilter = null;
    }
    segmentSerial = plan.nextSegmentSerial;
    activeVehicleId = plan.activeTarget;
    if (plan.ops.length > 0) {
      revision += 1;
      counters.transitionsApplied += plan.ops.length;
    }
    return { transitions, openedSegments, closedSegments };
  }

  function step(tick, stepOptions) {
    if (disposed) {
      return stepRefusal(MODE_REASONS.DISPOSED, { tick: currentTick, expectedTick: nextTickValue() });
    }
    if (faultState) {
      return deepFreeze({
        ...stepRefusal(MODE_REASONS.FAULTED, { tick: currentTick, expectedTick: nextTickValue() }),
        fault: copyFault(faultState),
        requiresHostPause: faultState.requiresHostPause === true,
      });
    }
    if (!isNonNegativeSafeInteger(tick)) {
      return stepRefusal(MODE_REASONS.INVALID_TICK, { tick: currentTick, expectedTick: nextTickValue() });
    }
    const expected = nextTickValue();
    if (tick !== expected) {
      const reason = currentTick !== null && tick <= currentTick
        ? MODE_REASONS.TICK_NOT_CURRENT
        : MODE_REASONS.TICK_NOT_NEXT;
      return stepRefusal(reason, { tick: currentTick, expectedTick: expected });
    }

    const directRequests = [];
    let directChange = null;
    if (stepOptions !== undefined) {
      const inspected = inspectPlainRecord(stepOptions);
      if (!inspected.ok) {
        return stepRefusal(inspected.reason, {
          tick: currentTick,
          expectedTick: expected,
          field: inspected.field,
        });
      }
      const unknown = rejectUnknownFields(inspected, STEP_OPTION_FIELDS);
      if (unknown) {
        return stepRefusal(unknown.reason, {
          tick: currentTick,
          expectedTick: expected,
          field: unknown.field,
        });
      }
      if (inspected.descriptors.has('requests')) {
        const rawRequests = fieldValue(inspected, 'requests');
        if (!Array.isArray(rawRequests)) {
          return stepRefusal(MODE_REASONS.MALFORMED_REQUEST, {
            tick: currentTick,
            expectedTick: expected,
            field: 'requests',
          });
        }
        if (rawRequests.length > maxRequests) {
          return stepRefusal(MODE_REASONS.REQUEST_LIMIT, {
            tick: currentTick,
            expectedTick: expected,
            field: 'requests',
          });
        }
        for (let index = 0; index < rawRequests.length; index += 1) {
          if (!Object.prototype.hasOwnProperty.call(rawRequests, index)) {
            return stepRefusal(MODE_REASONS.MALFORMED_REQUEST, {
              tick: currentTick,
              expectedTick: expected,
              field: `requests[${index}]`,
            });
          }
          const checked = validateRequest(rawRequests[index], context, tick, vehicles);
          if (!checked.ok) {
            return stepRefusal(checked.reason, {
              tick: currentTick,
              expectedTick: expected,
              field: checked.field,
              vehicleId: checked.vehicleId,
              action: checked.action,
            });
          }
          directRequests.push(checked.request);
        }
      }
      if (inspected.descriptors.has('vehicleChange')) {
        const rawChange = fieldValue(inspected, 'vehicleChange');
        const checked = validateVehicleChange(rawChange, context, tick, vehicles);
        if (!checked.ok) {
          return stepRefusal(checked.reason, {
            tick: currentTick,
            expectedTick: expected,
            field: checked.field,
            vehicleId: checked.vehicleId,
            action: VEHICLE_SWITCH_ACTION,
          });
        }
        directChange = checked.vehicleChange;
      }
    }

    if (pendingIntents.length + directRequests.length
      + (pendingVehicleChange ? 1 : 0) + (directChange ? 1 : 0) > maxRequests) {
      return stepRefusal(MODE_REASONS.REQUEST_LIMIT, { tick: currentTick, expectedTick: expected });
    }
    if (pendingVehicleChange !== null && directChange !== null) {
      return stepRefusal(MODE_REASONS.DUPLICATE_REQUEST, {
        tick: currentTick,
        expectedTick: expected,
        vehicleId: directChange.vehicleId,
        action: VEHICLE_SWITCH_ACTION,
      });
    }

    const suspended = suspensionReason();
    if (suspended) {
      return stepRefusal(suspended, { tick: currentTick, expectedTick: expected });
    }

    const requests = [...pendingIntents, ...directRequests];
    const vehicleChange = directChange ?? pendingVehicleChange;
    if (requests.length === 0 && !vehicleChange) {
      clearPendingState();
      currentTick = tick;
      counters.acceptedSteps += 1;
      return deepFreeze({
        ok: true,
        stepAccepted: true,
        batchAccepted: true,
        tick,
        expectedTick: tick + 1,
        reason: null,
        field: null,
        vehicleId: null,
        action: null,
        acceptedTick: tick,
        transitions: Object.freeze([]),
        openedSegments: Object.freeze([]),
        closedSegments: Object.freeze([]),
        seat: seatSnapshot(),
        revision,
        eventFaults: 0,
        eventsPublished: 0,
        requiresHostPause: false,
        fault: null,
      });
    }

    const blocked = transitionBlockReason();
    if (blocked) {
      return refuseBatchAtTick(tick, blocked);
    }

    const planned = planBatch(tick, requests, vehicleChange);
    if (!planned.ok) {
      return refuseBatchAtTick(tick, planned.reason, planned);
    }
    const plan = planned.plan;

    if (controllerActuate) {
      for (const op of plan.ops) {
        counters.actuationCalls += 1;
        try {
          const result = controllerActuate(deepFreeze({
            tick,
            vehicleId: op.vehicleId,
            action: op.action,
            fromMode: op.fromMode,
            toMode: op.toMode,
          }));
          if (result && typeof result === 'object' && result.ok === false) {
            throw new Error('controllerActuate returned failure');
          }
        } catch (error) {
          counters.actuationFaults += 1;
          let message = 'controllerActuate failed';
          try {
            if (error && typeof error.message === 'string') message = error.message.slice(0, 256);
            else message = String(error).slice(0, 256);
          } catch {
            message = 'controllerActuate failed';
          }
          faultState = deepFreeze({
            code: MODE_REASONS.CONTROLLER_ACTUATION_FAULT,
            message,
            tick,
            seat: seatSnapshot(),
            requiresHostPause: true,
          });
          return deepFreeze({
            ...stepRefusal(MODE_REASONS.CONTROLLER_ACTUATION_FAULT, {
              tick: currentTick,
              expectedTick: expected,
            }),
            fault: copyFault(faultState),
            requiresHostPause: true,
          });
        }
      }
    }

    const previousSeat = seatSnapshot();
    const previousFilterId = currentFilter ? currentFilter.filterId : null;
    consumePendingState();
    currentTick = tick;
    const applied = applyPlan(plan);
    counters.acceptedSteps += 1;
    const eventResult = publishEvents(plan.ops, tick);

    let clearFault = null;
    if (plan.filterPlan.clearReason) {
      clearFault = invokeKeyboardClear(plan.filterPlan.clearReason, {
        seat: previousSeat,
        filterId: previousFilterId,
      });
    }
    if (clearFault) {
      const fault = recordClearFault(clearFault);
      return deepFreeze({
        ok: false,
        stepAccepted: true,
        batchAccepted: true,
        tick,
        expectedTick: tick + 1,
        reason: MODE_REASONS.KEYBOARD_CLEAR_FAULT,
        field: null,
        vehicleId: null,
        action: null,
        acceptedTick: tick,
        transitions: Object.freeze(applied.transitions),
        openedSegments: Object.freeze(applied.openedSegments),
        closedSegments: Object.freeze(applied.closedSegments),
        seat: seatSnapshot(),
        revision,
        eventFaults: eventResult.faults,
        eventsPublished: eventResult.published,
        requiresHostPause: true,
        fault,
      });
    }

    return deepFreeze({
      ok: true,
      stepAccepted: true,
      batchAccepted: true,
      tick,
      expectedTick: tick + 1,
      reason: null,
      field: null,
      vehicleId: null,
      action: null,
      acceptedTick: tick,
      transitions: Object.freeze(applied.transitions),
      openedSegments: Object.freeze(applied.openedSegments),
      closedSegments: Object.freeze(applied.closedSegments),
      seat: seatSnapshot(),
      revision,
      eventFaults: eventResult.faults,
      eventsPublished: eventResult.published,
      requiresHostPause: false,
      fault: null,
    });
  }

  function submitIntent(request) {
    if (disposed) return refuse(MODE_REASONS.DISPOSED);
    if (faultState) return refuse(MODE_REASONS.FAULTED, { fault: copyFault(faultState) });
    const expected = nextTickValue();
    const checked = validateRequest(request, context, expected, vehicles);
    if (!checked.ok) return checked;
    const blocked = transitionBlockReason();
    if (blocked) {
      return refuse(blocked, {
        tick: expected,
        vehicleId: checked.request.vehicleId,
        action: checked.request.action,
      });
    }
    const vehicle = vehicles.get(checked.request.vehicleId);
    const spec = resolveTransition(vehicle.mode, checked.request.action);
    if (!spec) {
      return refuse(MODE_REASONS.INVALID_TRANSITION, {
        tick: expected,
        vehicleId: checked.request.vehicleId,
        action: checked.request.action,
      });
    }
    if (pendingIntents.length >= maxRequests) {
      return refuse(MODE_REASONS.REQUEST_LIMIT, {
        tick: expected,
        vehicleId: checked.request.vehicleId,
        action: checked.request.action,
      });
    }
    pendingIntents.push(checked.request);
    counters.intentsQueued += 1;
    return allow({
      queued: true,
      tick: checked.request.tick,
      vehicleId: checked.request.vehicleId,
      action: checked.request.action,
    });
  }

  function submitVehicleChange(change) {
    if (disposed) return refuse(MODE_REASONS.DISPOSED);
    if (faultState) return refuse(MODE_REASONS.FAULTED, { fault: copyFault(faultState) });
    const expected = nextTickValue();
    const checked = validateVehicleChange(change, context, expected, vehicles);
    if (!checked.ok) return checked;
    const blocked = transitionBlockReason();
    if (blocked) {
      return refuse(blocked, {
        tick: expected,
        vehicleId: checked.vehicleChange.vehicleId,
        action: VEHICLE_SWITCH_ACTION,
      });
    }
    if (pendingVehicleChange !== null) {
      return refuse(MODE_REASONS.DUPLICATE_REQUEST, {
        tick: expected,
        vehicleId: checked.vehicleChange.vehicleId,
        action: VEHICLE_SWITCH_ACTION,
      });
    }
    pendingVehicleChange = checked.vehicleChange;
    counters.intentsQueued += 1;
    return allow({
      queued: true,
      tick: checked.vehicleChange.tick,
      vehicleId: checked.vehicleChange.vehicleId,
      action: VEHICLE_SWITCH_ACTION,
    });
  }

  function clearInput(reason) {
    if (disposed) return refuse(MODE_REASONS.DISPOSED);
    if (typeof reason !== 'string'
      || !Object.prototype.hasOwnProperty.call(INPUT_CLEAR_REASONS, reason)
      && !Object.values(INPUT_CLEAR_REASONS).includes(reason)) {
      return refuse(MODE_REASONS.INVALID_FIELD, { field: 'reason' });
    }
    const removed = clearPendingState();
    const fault = invokeKeyboardClear(reason);
    if (fault) {
      const recorded = recordClearFault(fault);
      return deepFreeze({
        ok: false,
        reason: MODE_REASONS.KEYBOARD_CLEAR_FAULT,
        clearedIntents: removed,
        requiresHostPause: true,
        fault: recorded,
        seat: seatSnapshot(),
      });
    }
    return allow({ clearedIntents: removed, reason, seat: seatSnapshot() });
  }

  function syncHost(facts) {
    if (disposed) return refuse(MODE_REASONS.DISPOSED);
    const inspected = inspectPlainRecord(facts);
    if (!inspected.ok) return inspected;
    const unknown = rejectUnknownFields(inspected, HOST_CONTEXT_FIELDS);
    if (unknown) return unknown;
    const nextHost = { ...host };
    let changed = false;
    for (const name of inspected.names) {
      const value = fieldValue(inspected, name);
      if (typeof value !== 'boolean') {
        return refuse(MODE_REASONS.INVALID_FIELD, { field: name });
      }
      if (nextHost[name] !== value) {
        nextHost[name] = value;
        changed = true;
      }
    }
    if (!changed) {
      return allow({ host: copyHost(host), clearedIntents: 0, changed: false });
    }
    let highest = null;
    for (const name of HOST_CONTEXT_FIELDS) {
      if (nextHost[name] === true && host[name] !== true) {
        const entry = HOST_CLEAR_MAP[name];
        if (entry && (highest === null || entry.priority < highest.priority)) {
          highest = { ...entry, field: name };
        }
      }
    }
    for (const name of HOST_CONTEXT_FIELDS) host[name] = nextHost[name];
    if (highest) {
      const removed = clearPendingState();
      const fault = invokeKeyboardClear(highest.clear);
      if (fault) {
        const recorded = recordClearFault(fault);
        return deepFreeze({
          ok: false,
          reason: MODE_REASONS.KEYBOARD_CLEAR_FAULT,
          host: copyHost(host),
          clearedIntents: removed,
          requiresHostPause: true,
          fault: recorded,
        });
      }
      return allow({
        host: copyHost(host),
        clearedIntents: removed,
        changed: true,
        clearReason: highest.clear,
      });
    }
    return allow({ host: copyHost(host), clearedIntents: 0, changed: true });
  }

  function remapBindings(nextBindings) {
    if (disposed) return refuse(MODE_REASONS.DISPOSED);
    if (faultState) return refuse(MODE_REASONS.FAULTED, { fault: copyFault(faultState) });
    const inspected = inspectPlainRecord(nextBindings);
    if (!inspected.ok) return inspected;
    const merged = { ...bindings };
    for (const name of inspected.names) {
      if (!MODE_ACTIONS.includes(name)) {
        return refuse(MODE_REASONS.UNKNOWN_ACTION, { action: name });
      }
      merged[name] = fieldValue(inspected, name);
    }
    const checked = validateModeBindings(merged, {
      reservedKeys: extraReserved,
      requireAll: true,
    });
    if (!checked.ok) return checked;
    bindings = checked.bindings;
    const removed = clearPendingState();
    const fault = invokeKeyboardClear(INPUT_CLEAR_REASONS.REMAP);
    if (fault) {
      const recorded = recordClearFault(fault);
      return deepFreeze({
        ok: false,
        reason: MODE_REASONS.KEYBOARD_CLEAR_FAULT,
        bindings: deepFreeze({ ...bindings }),
        clearedIntents: removed,
        requiresHostPause: true,
        fault: recorded,
      });
    }
    return allow({
      bindings: deepFreeze({ ...bindings }),
      clearedIntents: removed,
      changed: true,
    });
  }

  function selectVehicle(vehicleId) {
    if (disposed) return refuse(MODE_REASONS.DISPOSED);
    if (vehicleId === null) {
      selectedVehicleId = null;
      return allow({ selectedVehicleId: null });
    }
    if (!isBoundedId(vehicleId)) {
      return refuse(MODE_REASONS.INVALID_VEHICLE_ID, { field: 'vehicleId' });
    }
    if (!vehicles.has(vehicleId)) {
      return refuse(MODE_REASONS.UNKNOWN_VEHICLE, { vehicleId });
    }
    selectedVehicleId = vehicleId;
    return allow({ selectedVehicleId });
  }

  function setLearningEligibility(vehicleId, eligible) {
    if (disposed) return refuse(MODE_REASONS.DISPOSED);
    if (!isBoundedId(vehicleId)) {
      return refuse(MODE_REASONS.INVALID_VEHICLE_ID, { field: 'vehicleId' });
    }
    const vehicle = vehicles.get(vehicleId);
    if (!vehicle) return refuse(MODE_REASONS.UNKNOWN_VEHICLE, { vehicleId });
    if (typeof eligible !== 'boolean') {
      return refuse(MODE_REASONS.INVALID_ELIGIBILITY, { vehicleId, field: 'eligible' });
    }
    vehicle.hostLearningEligible = eligible;
    return allow({ vehicleId, hostLearningEligible: eligible });
  }

  function acceptPlayerPacket(packet) {
    if (disposed) {
      return deepFreeze({ ok: false, ignored: true, reason: MODE_REASONS.DISPOSED });
    }
    const inspected = inspectPlainRecord(packet);
    if (!inspected.ok) {
      return deepFreeze({ ok: false, ignored: true, reason: inspected.reason, field: inspected.field ?? null });
    }
    const unknown = rejectUnknownFields(inspected, PACKET_FIELDS);
    if (unknown) {
      return deepFreeze({ ok: false, ignored: true, reason: unknown.reason, field: unknown.field ?? null });
    }
    const missing = requireFields(inspected, PACKET_FIELDS);
    if (missing) {
      return deepFreeze({ ok: false, ignored: true, reason: missing.reason, field: missing.field ?? null });
    }
    const vehicleId = fieldValue(inspected, 'vehicleId');
    const filterId = fieldValue(inspected, 'filterId');
    const tick = fieldValue(inspected, 'tick');
    if (!isBoundedId(vehicleId)) {
      return deepFreeze({ ok: false, ignored: true, reason: MODE_REASONS.INVALID_VEHICLE_ID });
    }
    if (!isBoundedId(filterId)) {
      return deepFreeze({ ok: false, ignored: true, reason: MODE_REASONS.INVALID_FIELD, field: 'filterId' });
    }
    if (!isNonNegativeSafeInteger(tick)) {
      return deepFreeze({ ok: false, ignored: true, reason: MODE_REASONS.INVALID_TICK, field: 'tick' });
    }
    if (faultState) {
      return deepFreeze({ ok: false, ignored: true, reason: MODE_REASONS.FAULTED });
    }
    if (currentFilter === null) {
      return deepFreeze({ ok: false, ignored: true, reason: MODE_REASONS.NO_PLAYER_SEAT });
    }
    if (filterId !== currentFilter.filterId) {
      return deepFreeze({ ok: false, ignored: true, reason: MODE_REASONS.STALE_INPUT_FILTER });
    }
    if (vehicleId !== currentFilter.vehicleId) {
      return deepFreeze({ ok: false, ignored: true, reason: MODE_REASONS.FOREIGN_VEHICLE });
    }
    const expected = nextTickValue();
    if (currentTick === null) {
      if (tick !== startTick) {
        return deepFreeze({ ok: false, ignored: true, reason: MODE_REASONS.STALE_INPUT_TICK });
      }
    } else if (tick !== currentTick && tick !== expected) {
      return deepFreeze({ ok: false, ignored: true, reason: MODE_REASONS.STALE_INPUT_TICK });
    }
    return deepFreeze({
      ok: true,
      accepted: true,
      ignored: false,
      reason: null,
      vehicleId,
      filterId,
      tick,
    });
  }

  function readModel(targetVehicleId) {
    let target = targetVehicleId;
    if (target === undefined) {
      target = (currentFilter && currentFilter.vehicleId)
        || selectedVehicleId
        || activeVehicleId
        || null;
    }
    if (target === null) {
      return deepFreeze({
        ok: false,
        reason: MODE_REASONS.UNKNOWN_VEHICLE,
        vehicleId: null,
        incarnation: null,
        subjectIdentity: null,
        mode: null,
        seatKind: null,
        label: null,
        learningEligible: false,
        openSegmentId: null,
        hostLearningEligible: false,
        selected: false,
        playerSeat: false,
        revision,
      });
    }
    if (!isBoundedId(target)) {
      return deepFreeze({
        ok: false,
        reason: MODE_REASONS.INVALID_VEHICLE_ID,
        vehicleId: null,
        incarnation: null,
        subjectIdentity: null,
        mode: null,
        seatKind: null,
        label: null,
        learningEligible: false,
        openSegmentId: null,
        hostLearningEligible: false,
        selected: false,
        playerSeat: false,
        revision,
      });
    }
    const vehicle = vehicles.get(target);
    if (!vehicle) {
      return deepFreeze({
        ok: false,
        reason: MODE_REASONS.UNKNOWN_VEHICLE,
        vehicleId: target,
        incarnation: null,
        subjectIdentity: null,
        mode: null,
        seatKind: null,
        label: null,
        learningEligible: false,
        openSegmentId: null,
        hostLearningEligible: false,
        selected: selectedVehicleId === target,
        playerSeat: false,
        revision,
      });
    }
    const open = vehicle.openSegment;
    return deepFreeze({
      ok: true,
      reason: null,
      vehicleId: vehicle.vehicleId,
      incarnation: vehicle.incarnation,
      subjectIdentity: `${vehicle.vehicleId}#${vehicle.incarnation}`,
      classId: vehicle.classId,
      playerId: vehicle.playerId,
      mode: vehicle.mode,
      seatKind: seatKindForMode(vehicle.mode),
      label: MODE_HUD_LABELS[vehicle.mode],
      learningEligible: open ? open.learningEligible === true : false,
      openSegmentId: open ? open.segmentId : null,
      hostLearningEligible: vehicle.hostLearningEligible,
      selected: selectedVehicleId === vehicle.vehicleId,
      playerSeat: currentFilter !== null && currentFilter.vehicleId === vehicle.vehicleId,
      revision,
    });
  }

  function stats() {
    let openSegments = 0;
    for (const vehicle of vehicles.values()) {
      if (vehicle.openSegment) openSegments += 1;
    }
    return deepFreeze({
      version: MODES_VERSION,
      tick: currentTick,
      nextTick: nextTickValue(),
      sessionId,
      worldEpoch,
      learningEpoch,
      vehicles: vehicles.size,
      openSegments,
      pendingIntents: pendingIntents.length,
      pendingVehicleChange: pendingVehicleChange !== null,
      retainedBatches: 0,
      historyRetained: 0,
      revision,
      disposed,
      requiresHostPause: faultState !== null && faultState.requiresHostPause === true,
      ...counters,
    });
  }

  function snapshot() {
    return deepFreeze({
      version: MODES_VERSION,
      schemaVersion: MODES_SCHEMA_VERSION,
      units: MODES_UNITS,
      sessionId,
      worldEpoch,
      learningEpoch,
      tick: currentTick,
      nextTick: nextTickValue(),
      revision,
      disposed,
      selectedVehicleId,
      activeVehicleId,
      host: copyHost(host),
      bindings: { ...bindings },
      seat: seatSnapshot(),
      filter: inputFilterSnapshot(),
      vehicles: listVehiclesSnapshot(),
      openSegments: openSegmentsSnapshot(),
      pendingIntents: pendingIntents.map((entry) => Object.freeze({
        tick: entry.tick,
        vehicleId: entry.vehicleId,
        action: entry.action,
        incarnation: entry.incarnation,
      })),
      pendingVehicleChange: pendingVehicleChange
        ? Object.freeze({
            tick: pendingVehicleChange.tick,
            vehicleId: pendingVehicleChange.vehicleId,
            incarnation: pendingVehicleChange.incarnation,
          })
        : null,
      fault: copyFault(faultState),
      counters: { ...counters },
    });
  }

  function dispose() {
    if (disposed) {
      return deepFreeze({
        ok: true,
        disposed: true,
        alreadyDisposed: true,
        clearedIntents: 0,
        fault: null,
      });
    }
    const removed = clearPendingState();
    const fault = invokeKeyboardClear(INPUT_CLEAR_REASONS.DISPOSE);
    if (fault) counters.keyboardClearFaults += 1;
    disposed = true;
    currentFilter = null;
    selectedVehicleId = null;
    activeVehicleId = null;
    currentTick = null;
    faultState = null;
    vehicles.clear();
    return deepFreeze({
      ok: true,
      disposed: true,
      alreadyDisposed: false,
      clearedIntents: removed,
      fault: fault ? copyFault(fault) : null,
    });
  }

  function reset(input) {
    if (disposed) return refuse(MODE_REASONS.DISPOSED);
    const inspected = inspectPlainRecord(input);
    if (!inspected.ok) return inspected;
    const unknown = rejectUnknownFields(inspected, ['sessionId', 'worldEpoch', 'learningEpoch', 'startTick']);
    if (unknown) return unknown;
    let nextSession = sessionId;
    if (inspected.descriptors.has('sessionId')) {
      nextSession = fieldValue(inspected, 'sessionId');
      if (!isBoundedId(nextSession)) {
        return refuse(MODE_REASONS.INVALID_IDENTITY, { field: 'sessionId' });
      }
    }
    let nextWorldEpoch = worldEpoch;
    if (inspected.descriptors.has('worldEpoch')) {
      nextWorldEpoch = fieldValue(inspected, 'worldEpoch');
      if (!isNonNegativeSafeInteger(nextWorldEpoch)) {
        return refuse(MODE_REASONS.INVALID_FIELD, { field: 'worldEpoch' });
      }
    }
    let nextLearningEpoch = nextSession === sessionId ? learningEpoch : 0;
    if (inspected.descriptors.has('learningEpoch')) {
      nextLearningEpoch = fieldValue(inspected, 'learningEpoch');
      if (!isNonNegativeSafeInteger(nextLearningEpoch)) {
        return refuse(MODE_REASONS.INVALID_FIELD, { field: 'learningEpoch' });
      }
    }
    let nextStartTick = 0;
    if (inspected.descriptors.has('startTick')) {
      nextStartTick = fieldValue(inspected, 'startTick');
      if (!isNonNegativeSafeInteger(nextStartTick)) {
        return refuse(MODE_REASONS.INVALID_TICK, { field: 'startTick' });
      }
    }
    if (nextSession === sessionId && nextWorldEpoch <= worldEpoch) {
      return refuse(MODE_REASONS.RESET_REQUIRES_NEW_SESSION_OR_EPOCH);
    }
    if (bus) {
      if (nextSession !== bus.sessionId) {
        return refuse(MODE_REASONS.FOREIGN_SESSION, { field: 'sessionId' });
      }
      if (nextWorldEpoch !== bus.worldEpoch) {
        return refuse(MODE_REASONS.FOREIGN_WORLD_EPOCH, { field: 'worldEpoch' });
      }
      if (nextLearningEpoch !== bus.learningEpoch) {
        return refuse(MODE_REASONS.FOREIGN_LEARNING_EPOCH, { field: 'learningEpoch' });
      }
    }
    const fault = invokeKeyboardClear(INPUT_CLEAR_REASONS.RESET);
    if (fault) {
      recordClearFault(fault);
      return deepFreeze({
        ok: false,
        reason: MODE_REASONS.KEYBOARD_CLEAR_FAULT,
        requiresHostPause: true,
        fault: copyFault(faultState),
      });
    }
    clearPendingState();
    sessionId = nextSession;
    worldEpoch = nextWorldEpoch;
    learningEpoch = nextLearningEpoch;
    context.sessionId = nextSession;
    context.worldEpoch = nextWorldEpoch;
    context.learningEpoch = nextLearningEpoch;
    startTick = nextStartTick;
    currentTick = null;
    vehicles.clear();
    currentFilter = null;
    selectedVehicleId = null;
    activeVehicleId = null;
    filterSerial = 0;
    segmentSerial = 0;
    eventSerial = 0;
    revision = 0;
    faultState = null;
    for (const name of HOST_CONTEXT_FIELDS) host[name] = false;
    for (const key of Object.keys(counters)) counters[key] = 0;
    const defaultBindings = validateModeBindings(PROPOSED_MODE_BINDINGS, {
      reservedKeys: extraReserved,
      requireAll: true,
    });
    bindings = defaultBindings.ok ? defaultBindings.bindings : PROPOSED_MODE_BINDINGS;
    return allow({
      reset: true,
      sessionId,
      worldEpoch,
      learningEpoch,
      startTick,
      nextTick: startTick,
    });
  }

  const authority = {
    get sessionId() { return sessionId; },
    get worldEpoch() { return worldEpoch; },
    get learningEpoch() { return learningEpoch; },
    get tick() { return currentTick; },
    get nextTick() { return nextTickValue(); },
    get startTick() { return startTick; },
    get disposed() { return disposed; },
    get fault() { return copyFault(faultState); },
    get revision() { return revision; },
    get seat() { return seatSnapshot(); },
    get inputFilter() { return inputFilterSnapshot(); },
    get selectedVehicleId() { return selectedVehicleId; },
    get activeVehicleId() { return activeVehicleId; },
    get bindings() { return deepFreeze({ ...bindings }); },
    get host() { return copyHost(host); },

    registerVehicle: registerVehicleInternal,
    getVehicle(vehicleId) {
      if (!isBoundedId(vehicleId)) return null;
      const vehicle = vehicles.get(vehicleId);
      return vehicle ? vehicleSnapshot(vehicle) : null;
    },
    listVehicles: listVehiclesSnapshot,
    getOpenSegment(vehicleId) {
      if (!isBoundedId(vehicleId)) return null;
      const vehicle = vehicles.get(vehicleId);
      return vehicle && vehicle.openSegment ? copySegment(vehicle.openSegment) : null;
    },
    openSegments: openSegmentsSnapshot,
    selectVehicle,
    setLearningEligibility,
    submitIntent,
    submitVehicleChange,
    step,
    clearInput,
    syncHost,
    remapBindings,
    resolveAction(code) { return resolveModeAction(code, bindings); },
    acceptPlayerPacket,
    readModel,
    stats,
    snapshot,
    dispose,
    reset,
  };

  return Object.freeze(authority);
}
