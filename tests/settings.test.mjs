/**
 * Deterministic tests for persisted settings, preferences and key remapping
 * (PBI 345).
 *
 * Uses the fixed 120 Hz tick contract, explicit fixtures and an in-memory
 * persistence adapter; no wall clock, timers, real DOM, browser, network or
 * unseeded randomness is involved.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BASE_RESERVED_KEYS,
  MODE_ACTIONS,
  PROPOSED_MODE_BINDINGS,
  createControlAuthority,
} from '../src/sim/modes.js';
import {
  DEFAULT_BINDINGS,
  DEFAULT_PREFERENCES,
  SETTINGS_ACTION_LABELS,
  SETTINGS_DEFAULTS,
  SETTINGS_HOTKEY,
  SETTINGS_PLAYER_ID,
  SETTINGS_PREFERENCE_SPECS,
  SETTINGS_REASONS,
  SETTINGS_RESERVED_KEYS,
  SETTINGS_SCHEMA_VERSION,
  SETTINGS_SOURCES,
  SETTINGS_VERSION,
  createSettings,
  createSettingsService,
  evaluateSettingsKey,
  keyLabelForCode,
  loadSettingsFromRow,
  nextPreferenceValue,
  preferenceValueLabel,
  resolveSettingsAction,
  validateControlPreferences,
  validateSettingsDocument,
  validateSettingsRow,
} from '../src/core/settings.js';
import {
  PANEL_CLOSE_REASONS,
  PANEL_REFRESH_CODES,
  createPanelHost,
} from '../src/ui/panels.js';
import { createSettingsPanel } from '../src/ui/settings-panel.js';
import {
  createMemoryStorageAdapter,
  createPersistenceRepository,
} from '../src/core/persistence.js';
import { assertCanonicalEqual, canonicalClone, canonicalJSON } from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Fake DOM for panel contract checks (no real DOM/browser)                   */
/* -------------------------------------------------------------------------- */

function isAncestor(ancestor, node) {
  let cursor = node;
  while (cursor) {
    if (cursor === ancestor) return true;
    cursor = cursor.parentNode;
  }
  return false;
}

class FakeElement {
  constructor(doc, tagName) {
    this.ownerDocument = doc;
    this.tagName = String(tagName).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.className = '';
    this.id = '';
    this._text = '';
    this.focusCalls = 0;
  }

  get textContent() {
    return this._text;
  }

  set textContent(value) {
    this._text = String(value);
    for (const child of [...this.children]) this.removeChild(child);
  }

  get isConnected() {
    let cursor = this;
    while (cursor) {
      if (cursor === this.ownerDocument.body) return true;
      cursor = cursor.parentNode;
    }
    return false;
  }

  setAttribute(name, value) {
    const key = String(name);
    const text = String(value);
    this.attributes.set(key, text);
    if (key === 'id') this.id = text;
  }

  getAttribute(name) {
    const key = String(name);
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(String(name));
  }

  removeAttribute(name) {
    this.attributes.delete(String(name));
  }

  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index === -1) return node;
    this.children.splice(index, 1);
    if (isAncestor(node, this.ownerDocument.activeElement)) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
    node.parentNode = null;
    return node;
  }

  replaceChildren(...nodes) {
    for (const child of [...this.children]) this.removeChild(child);
    for (const node of nodes) this.appendChild(node);
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }

  removeEventListener(type, handler) {
    const list = this.listeners.get(type);
    if (!list) return;
    const index = list.indexOf(handler);
    if (index !== -1) list.splice(index, 1);
  }

  dispatchEvent(type, event = {}) {
    const payload = {
      type,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
      ...event,
    };
    for (const handler of [...(this.listeners.get(type) || [])]) handler(payload);
    const property = this[`on${type}`];
    if (typeof property === 'function') property(payload);
    return payload;
  }

  click() {
    return this.dispatchEvent('click');
  }

  focus() {
    if (!this.isConnected || this.disabled) return;
    let cursor = this;
    while (cursor && cursor !== this.ownerDocument.body) {
      if (cursor.hidden) return;
      cursor = cursor.parentNode;
      if (!cursor) return;
    }
    this.focusCalls++;
    this.ownerDocument.activeElement = this;
  }
}

function createFakeDocument() {
  const doc = {
    globalListenerAdds: 0,
    activeElement: null,
    body: null,
    documentElement: null,
    createElement(tag) {
      return new FakeElement(doc, tag);
    },
    addEventListener() {
      doc.globalListenerAdds++;
    },
    removeEventListener() {},
    getElementById(id) {
      const visit = (node) => {
        if (node.id === id) return node;
        for (const child of node.children || []) {
          const found = visit(child);
          if (found) return found;
        }
        return null;
      };
      return visit(doc.body);
    },
  };
  doc.body = new FakeElement(doc, 'body');
  doc.body.parentNode = doc;
  doc.documentElement = doc.body;
  doc.activeElement = doc.body;
  return doc;
}

function createFakePort(doc, hostRef) {
  const port = {
    paused: false,
    calls: [],
    suspendForPanel(panel) {
      port.calls.push({ type: 'suspend', panelId: panel.id });
      const token = { paused: port.paused, panelId: panel.id };
      port.paused = true;
      return token;
    },
    resumeAfterPanel(token) {
      port.calls.push({ type: 'resume', panelId: token.panelId, paused: token.paused });
      port.paused = token.paused;
    },
    restoreFocus(target) {
      port.calls.push({ type: 'restoreFocus', targetId: target?.id || target?.className || null });
      if (target && typeof target.focus === 'function' && target.isConnected) {
        target.focus();
        return doc.activeElement === target;
      }
      return false;
    },
    escape(panel) {
      port.calls.push({ type: 'escape', panelId: panel.id });
      return hostRef.host.closeActive(PANEL_CLOSE_REASONS.ESCAPE);
    },
  };
  return port;
}

function collectElements(root, tagName) {
  const out = [];
  const wanted = String(tagName).toUpperCase();
  const walk = (node) => {
    if (String(node.tagName).toUpperCase() === wanted) out.push(node);
    for (const child of node.children || []) walk(child);
  };
  walk(root);
  return out;
}

function collectText(root) {
  const parts = [];
  const walk = (node) => {
    if (node._text) parts.push(node._text);
    for (const child of node.children || []) walk(child);
  };
  walk(root);
  return parts.join(' ');
}

async function flushMicrotasks(count = 32) {
  for (let i = 0; i < count; i++) await Promise.resolve();
}

/* -------------------------------------------------------------------------- */
/* Defaults, sources and document validation                                  */
/* -------------------------------------------------------------------------- */

test('documented defaults are frozen, non-colliding and missing rows load them with explicit DEFAULTS source', () => {
  assert.equal(SETTINGS_VERSION, '345-settings-v1');
  assert.equal(SETTINGS_SCHEMA_VERSION, 1);
  assert.equal(SETTINGS_PLAYER_ID, 'player:local');
  assert.equal(SETTINGS_HOTKEY, 'KeyO');
  assert.equal(Object.isFrozen(SETTINGS_DEFAULTS), true);
  assert.equal(Object.isFrozen(SETTINGS_DEFAULTS.controlPreferences), true);
  assert.equal(Object.isFrozen(DEFAULT_BINDINGS), true);
  assert.equal(Object.isFrozen(DEFAULT_PREFERENCES), true);
  assert.equal(Object.isFrozen(SETTINGS_PREFERENCE_SPECS), true);

  assert.equal(SETTINGS_DEFAULTS.controlPreferences.schemaVersion, 1);
  assert.equal(SETTINGS_DEFAULTS.controlPreferences.version, 1);
  assertCanonicalEqual(SETTINGS_DEFAULTS.controlPreferences.bindings, PROPOSED_MODE_BINDINGS);
  assert.equal(DEFAULT_BINDINGS.TAKE_MANUAL, 'KeyE');
  assert.equal(DEFAULT_BINDINGS.REQUEST_LEARNING, 'KeyU');
  assert.equal(DEFAULT_BINDINGS.RETURN_TO_AUTO, 'KeyZ');
  assert.equal(DEFAULT_BINDINGS.LEAVE_LEARNING, null);

  assert.deepEqual(
    { ...SETTINGS_DEFAULTS.controlPreferences.preferences },
    { cameraMode: 0, units: 'metric', quality: 0, weather: 0, muted: false },
  );
  assert.deepEqual(
    SETTINGS_PREFERENCE_SPECS.map((spec) => spec.key),
    ['cameraMode', 'units', 'quality', 'weather', 'muted'],
  );

  for (const action of MODE_ACTIONS) {
    const code = DEFAULT_BINDINGS[action];
    if (code !== null) {
      assert.equal(BASE_RESERVED_KEYS.includes(code), false, `${action} default key must be free`);
      assert.equal(SETTINGS_RESERVED_KEYS.includes(code), false, `${action} default key must stay unreserved`);
      assert.equal(typeof SETTINGS_ACTION_LABELS[action], 'string');
    }
  }
  for (const reserved of ['KeyM', 'KeyL', 'KeyG', 'KeyI', 'KeyR', 'Escape', 'Tab', 'KeyO']) {
    assert.equal(SETTINGS_RESERVED_KEYS.includes(reserved), true, `${reserved} must be reserved`);
  }
  assert.equal(BASE_RESERVED_KEYS.includes(SETTINGS_HOTKEY), true);

  for (const missingRow of [undefined, null]) {
    const loaded = loadSettingsFromRow(missingRow);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.code, SETTINGS_REASONS.DEFAULTS);
    assert.equal(loaded.loadedFromRow, false);
    assert.equal(loaded.settingsSource, SETTINGS_SOURCES.DEFAULTS);
    assert.equal(loaded.settingsSourceReason, null);
    assert.equal(loaded.controlPreferences.version, 1);
    assertCanonicalEqual(loaded.controlPreferences, SETTINGS_DEFAULTS.controlPreferences);
  }

  const controller = createSettings();
  const initial = controller.snapshot();
  assert.equal(initial.settingsSource, SETTINGS_SOURCES.DEFAULTS);
  assert.equal(initial.version, 1);
  assertCanonicalEqual(initial.controlPreferences, SETTINGS_DEFAULTS.controlPreferences);
  assertCanonicalEqual(controller.applyRow(undefined).controlPreferences, SETTINGS_DEFAULTS.controlPreferences);
  assert.equal(controller.snapshot().settingsSource, SETTINGS_SOURCES.DEFAULTS);
});

test('malformed settings documents and rows are rejected fail-closed with explicit codes', () => {
  const base = canonicalClone(SETTINGS_DEFAULTS.controlPreferences);

  const extraField = validateControlPreferences({ ...base, extra: true });
  assert.equal(extraField.ok, false);
  assert.equal(extraField.code, SETTINGS_REASONS.INVALID_SETTINGS);

  const reserved = validateControlPreferences({
    ...base,
    bindings: { ...base.bindings, TAKE_MANUAL: 'KeyM' },
  });
  assert.equal(reserved.ok, false);
  assert.equal(reserved.code, SETTINGS_REASONS.RESERVED_KEY_COLLISION);

  const duplicate = validateControlPreferences({
    ...base,
    bindings: { ...base.bindings, TAKE_MANUAL: 'KeyU' },
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, SETTINGS_REASONS.DUPLICATE_BINDING);

  for (const version of [0, -1, 1.5, Number.NaN, '1']) {
    const result = validateControlPreferences({ ...base, version });
    assert.equal(result.ok, false, `version ${String(version)} must be refused`);
    assert.equal(result.code, SETTINGS_REASONS.INVALID_VERSION);
  }

  const invalidValue = validateControlPreferences({
    ...base,
    preferences: { ...base.preferences, cameraMode: 99 },
  });
  assert.equal(invalidValue.ok, false);
  assert.equal(invalidValue.code, SETTINGS_REASONS.INVALID_PREFERENCE_VALUE);

  const missingPref = canonicalClone(base);
  delete missingPref.preferences.weather;
  const missingPrefResult = validateControlPreferences(missingPref);
  assert.equal(missingPrefResult.ok, false);
  assert.equal(missingPrefResult.code, SETTINGS_REASONS.INVALID_PREFERENCES);

  const wrongUnit = validateControlPreferences({
    ...base,
    preferences: { ...base.preferences, units: 'imperial' },
  });
  assert.equal(wrongUnit.ok, false);
  assert.equal(wrongUnit.code, SETTINGS_REASONS.INVALID_PREFERENCE_VALUE);

  const body = { settingsVersion: 1, controlPreferences: base };
  assert.equal(validateSettingsDocument(body).ok, true);
  const newerBody = validateSettingsDocument({ ...body, settingsVersion: 2 });
  assert.equal(newerBody.ok, false);
  assert.equal(newerBody.code, SETTINGS_REASONS.INVALID_ROW);
  assert.equal(newerBody.reason, SETTINGS_REASONS.INVALID_VERSION);

  const validRow = { playerId: SETTINGS_PLAYER_ID, body };
  assert.equal(validateSettingsRow(validRow).ok, true);
  const mismatch = validateSettingsRow({ ...validRow, playerId: 'player:other' });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, SETTINGS_REASONS.ROW_KEY_MISMATCH);

  const loadedInvalid = loadSettingsFromRow({
    playerId: SETTINGS_PLAYER_ID,
    body: { settingsVersion: 1, controlPreferences: { ...base, version: 0 } },
  });
  assert.equal(loadedInvalid.ok, false);
  assert.equal(loadedInvalid.code, SETTINGS_REASONS.INVALID_ROW);
  assert.equal(loadedInvalid.settingsSource, SETTINGS_SOURCES.DEFAULTS_INVALID);
  assert.equal(loadedInvalid.settingsSourceReason, SETTINGS_REASONS.INVALID_ROW);
  assertCanonicalEqual(loadedInvalid.controlPreferences, SETTINGS_DEFAULTS.controlPreferences);

  assert.equal(keyLabelForCode('KeyE'), 'E');
  assert.equal(keyLabelForCode('Digit3'), '3');
  assert.equal(keyLabelForCode('ArrowUp'), '↑');
  assert.equal(keyLabelForCode('Space'), 'Space');
  assert.equal(keyLabelForCode(null), 'Unbound');
  assert.equal(preferenceValueLabel('cameraMode', 2), 'Bonnet');
  assert.equal(preferenceValueLabel('quality', 3), 'Performance');
  assert.equal(preferenceValueLabel('muted', true), 'Muted');
  assert.equal(preferenceValueLabel('units', 'metric'), 'Metric (km/h, SI)');
  assert.equal(nextPreferenceValue('cameraMode', 5), 0);
  assert.equal(nextPreferenceValue('muted', false), true);
  assert.equal(nextPreferenceValue('muted', true), false);
  assert.equal(nextPreferenceValue('units', 'metric'), 'metric');
  assert.equal(nextPreferenceValue('missing', 0), null);
});

/* -------------------------------------------------------------------------- */
/* Remapping contract and monotonic version                                   */
/* -------------------------------------------------------------------------- */

test('remapping refuses reserved/modifier/invalid/duplicate keys and preserves the old key mapping', () => {
  const settings = createSettings();

  for (const reserved of ['KeyM', 'KeyL', 'KeyG', 'KeyI', 'KeyR', 'KeyO', 'Tab', 'Escape', 'KeyW', 'Space', 'Enter']) {
    const outcome = settings.remap('TAKE_MANUAL', reserved);
    assert.equal(outcome.ok, false, `${reserved} must be refused`);
    assert.equal(outcome.code, SETTINGS_REASONS.RESERVED_KEY_COLLISION, reserved);
    assert.equal(outcome.reason, SETTINGS_REASONS.RESERVED_KEY_COLLISION);
    assert.equal(outcome.changed, false);
    assert.equal(settings.version, 1);
    assert.equal(settings.bindings.TAKE_MANUAL, 'KeyE');
  }

  const modifier = settings.remap('TAKE_MANUAL', 'ShiftLeft');
  assert.equal(modifier.ok, false);
  assert.equal(modifier.code, SETTINGS_REASONS.MODIFIER_KEY_FORBIDDEN);
  const invalidCode = settings.remap('TAKE_MANUAL', 'not a key code!');
  assert.equal(invalidCode.ok, false);
  assert.equal(invalidCode.code, SETTINGS_REASONS.INVALID_KEY_CODE);
  const nonString = settings.remap('TAKE_MANUAL', 42);
  assert.equal(nonString.ok, false);
  assert.equal(nonString.code, SETTINGS_REASONS.INVALID_KEY_CODE);
  const unknownAction = settings.remap('FLY', 'KeyK');
  assert.equal(unknownAction.ok, false);
  assert.equal(unknownAction.code, SETTINGS_REASONS.UNKNOWN_ACTION);

  const duplicate = settings.remap('TAKE_MANUAL', 'KeyU');
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, SETTINGS_REASONS.DUPLICATE_BINDING);
  assert.equal(duplicate.conflictAction, 'REQUEST_LEARNING');
  assert.equal(settings.version, 1);
  assertCanonicalEqual(settings.bindings, DEFAULT_BINDINGS);

  const unchanged = settings.remap('TAKE_MANUAL', 'KeyE');
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.code, SETTINGS_REASONS.UNCHANGED);
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.version, 1);

  const remapped = settings.remap('TAKE_MANUAL', 'KeyK');
  assert.equal(remapped.ok, true);
  assert.equal(remapped.code, SETTINGS_REASONS.CHANGED);
  assert.equal(remapped.changed, true);
  assert.equal(remapped.version, 2);
  assert.equal(Object.isFrozen(remapped.controlPreferences), true);
  assert.equal(Object.isFrozen(remapped.controlPreferences.bindings), true);
  assertCanonicalEqual(settings.bindings, {
    TAKE_MANUAL: 'KeyK',
    REQUEST_LEARNING: 'KeyU',
    RETURN_TO_AUTO: 'KeyZ',
    LEAVE_LEARNING: null,
  });
  assertCanonicalEqual(SETTINGS_DEFAULTS.controlPreferences.bindings, DEFAULT_BINDINGS, 'defaults must stay immutable');

  const snapshot = settings.snapshot();
  assert.equal(resolveSettingsAction(snapshot, 'KeyK'), 'TAKE_MANUAL');
  assert.equal(resolveSettingsAction(snapshot, 'KeyE'), null);
  assert.equal(resolveSettingsAction(snapshot, 'KeyU'), 'REQUEST_LEARNING');
  assert.equal(resolveSettingsAction(snapshot, 'KeyZ'), 'RETURN_TO_AUTO');
  for (const reserved of ['KeyM', 'KeyL', 'KeyG', 'KeyO']) {
    assert.equal(resolveSettingsAction(snapshot, reserved), null);
  }

  const acceptedKey = evaluateSettingsKey(snapshot, { code: 'KeyK' });
  assert.equal(acceptedKey.ok, true);
  assert.equal(acceptedKey.action, 'TAKE_MANUAL');
  assert.equal(evaluateSettingsKey(snapshot, { code: 'KeyE' }).action, null);
  assert.equal(evaluateSettingsKey(snapshot, { code: 'KeyK', paused: true }).reason, 'PAUSED');
  assert.equal(evaluateSettingsKey(snapshot, { code: 'KeyK', dialogOpen: true }).reason, 'DIALOG_OPEN');
  assert.equal(evaluateSettingsKey(snapshot, { code: 'KeyK', panelOpen: true }).reason, 'PANEL_OPEN');
  assert.equal(evaluateSettingsKey(snapshot, { code: 'KeyK', editableFocus: true }).reason, 'EDITABLE_FOCUS');
  assert.equal(evaluateSettingsKey(snapshot, { code: 'KeyK', repeat: true }).reason, 'REPEAT_IGNORED');
  assert.equal(evaluateSettingsKey(snapshot, { code: 'KeyK', metaKey: true }).reason, 'MODIFIER_SHORTCUT_REJECTED');
  assert.equal(evaluateSettingsKey(snapshot, { code: 'KeyK', imeComposing: true }).reason, 'IME_COMPOSING');
  assert.equal(evaluateSettingsKey(snapshot, { code: 'KeyK', modifierOnly: true }).reason, 'MODIFIER_ONLY');
  assert.equal(evaluateSettingsKey(snapshot, { code: 'KeyK', inputBlocked: true }).reason, 'INPUT_BLOCKED');
  assert.equal(evaluateSettingsKey(snapshot, { code: 'KeyK', remapInProgress: true }).reason, 'REMAP_IN_PROGRESS');
  assert.equal(evaluateSettingsKey(snapshot, { code: 'KeyK', pageHide: true }).reason, 'PAGE_HIDE');
  const overridden = evaluateSettingsKey(snapshot, {
    code: 'KeyE',
    bindings: { ...DEFAULT_BINDINGS },
  });
  assert.equal(overridden.ok, false);
  assert.equal(overridden.reason, SETTINGS_REASONS.INVALID_OPTIONS);

  const unbound = settings.remap('REQUEST_LEARNING', null);
  assert.equal(unbound.ok, true);
  assert.equal(unbound.version, 3);
  assert.equal(settings.bindings.REQUEST_LEARNING, null);
  assert.equal(resolveSettingsAction(settings.snapshot(), 'KeyU'), null);

  const rebound = settings.remap('TAKE_MANUAL', 'KeyE');
  assert.equal(rebound.ok, true);
  assert.equal(rebound.version, 4);
  assert.equal(resolveSettingsAction(settings.snapshot(), 'KeyE'), 'TAKE_MANUAL');

  const reset = settings.reset();
  assert.equal(reset.ok, true);
  assert.equal(reset.changed, true);
  assert.equal(reset.version, 5);
  assertCanonicalEqual(settings.bindings, DEFAULT_BINDINGS);
  assertCanonicalEqual(settings.preferences, DEFAULT_PREFERENCES);
});

test('version is monotonic; no-ops and reset move it only on real differences', () => {
  const settings = createSettings();

  let outcome = settings.reset();
  assert.equal(outcome.ok, true);
  assert.equal(outcome.code, SETTINGS_REASONS.UNCHANGED);
  assert.equal(outcome.changed, false);
  assert.equal(outcome.version, 1);

  outcome = settings.setPreference('cameraMode', 0);
  assert.equal(outcome.code, SETTINGS_REASONS.UNCHANGED);
  assert.equal(settings.version, 1);

  outcome = settings.setPreference('cameraMode', 3);
  assert.equal(outcome.code, SETTINGS_REASONS.CHANGED);
  assert.equal(outcome.changed, true);
  assert.equal(outcome.version, 2);
  assert.equal(settings.preferences.cameraMode, 3);

  outcome = settings.setPreference('cameraMode', 3);
  assert.equal(outcome.code, SETTINGS_REASONS.UNCHANGED);
  assert.equal(settings.version, 2);

  outcome = settings.setPreference('units', 'imperial');
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, SETTINGS_REASONS.INVALID_PREFERENCE_VALUE);
  assert.equal(settings.version, 2);

  outcome = settings.setPreference('unknown', 'x');
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, SETTINGS_REASONS.UNKNOWN_PREFERENCE);
  assert.equal(settings.version, 2);

  outcome = settings.setPreference('muted', true);
  assert.equal(outcome.code, SETTINGS_REASONS.CHANGED);
  assert.equal(outcome.version, 3);

  outcome = settings.remap('RETURN_TO_AUTO', 'KeyK');
  assert.equal(outcome.code, SETTINGS_REASONS.CHANGED);
  assert.equal(outcome.version, 4);

  outcome = settings.reset();
  assert.equal(outcome.code, SETTINGS_REASONS.CHANGED);
  assert.equal(outcome.version, 5);
  assertCanonicalEqual(settings.bindings, DEFAULT_BINDINGS);
  assertCanonicalEqual(settings.preferences, DEFAULT_PREFERENCES);

  outcome = settings.reset();
  assert.equal(outcome.code, SETTINGS_REASONS.UNCHANGED);
  assert.equal(outcome.version, 5);
  outcome = settings.setPreference('muted', false);
  assert.equal(outcome.code, SETTINGS_REASONS.UNCHANGED);
  assert.equal(settings.version, 5);
  outcome = settings.remap('TAKE_MANUAL', 'KeyE');
  assert.equal(outcome.code, SETTINGS_REASONS.UNCHANGED);
  assert.equal(settings.version, 5);

  // Values that return to defaults by explicit choices still keep the monotonic
  // version; resetting then has no real difference to write.
  outcome = settings.setPreference('cameraMode', 1);
  assert.equal(outcome.version, 6);
  outcome = settings.setPreference('cameraMode', 0);
  assert.equal(outcome.version, 7);
  assert.equal(settings.preferences.cameraMode, 0);
  outcome = settings.reset();
  assert.equal(outcome.code, SETTINGS_REASONS.UNCHANGED);
  assert.equal(outcome.changed, false);
  assert.equal(outcome.version, 7);
  assertCanonicalEqual(settings.snapshot().controlPreferences.preferences, DEFAULT_PREFERENCES);
});

test('remapped keys drive all six mode transitions through the same abstract actions', () => {
  const settings = createSettings();
  for (const [action, code] of [
    ['TAKE_MANUAL', 'KeyK'],
    ['REQUEST_LEARNING', 'KeyN'],
    ['RETURN_TO_AUTO', 'Digit1'],
    ['LEAVE_LEARNING', 'Digit2'],
  ]) {
    const remapped = settings.remap(action, code);
    assert.equal(remapped.ok, true, `${action} -> ${code}`);
    assert.equal(remapped.changed, true);
  }
  assert.equal(settings.version, 5);

  const authority = createControlAuthority({
    sessionId: 'session:settings-remap',
    vehicles: [{ vehicleId: 'vehicle:hero:0', classId: 'akari-r', playerId: SETTINGS_PLAYER_ID }],
  });
  const sync = authority.remapBindings(settings.bindings);
  assert.equal(sync.ok, true);
  assert.equal(authority.resolveAction('KeyK'), 'TAKE_MANUAL');
  assert.equal(authority.resolveAction('KeyN'), 'REQUEST_LEARNING');
  assert.equal(authority.resolveAction('Digit1'), 'RETURN_TO_AUTO');
  assert.equal(authority.resolveAction('Digit2'), 'LEAVE_LEARNING');
  assert.equal(authority.resolveAction('KeyE'), null);

  let tick = 0;
  const press = (code) => {
    const key = evaluateSettingsKey(settings.snapshot(), { code });
    assert.equal(key.ok, true, `${code} should pass host gates`);
    assert.equal(typeof key.action, 'string');
    const submitted = authority.submitIntent({
      tick: authority.nextTick,
      vehicleId: 'vehicle:hero:0',
      action: key.action,
    });
    assert.equal(submitted.ok, true, `${code} -> ${key.action} should queue: ${submitted.reason}`);
    const stepped = authority.step(tick);
    assert.equal(stepped.ok, true, `tick ${tick}: ${stepped.reason}`);
    assert.equal(stepped.batchAccepted, true);
    tick += 1;
    return stepped;
  };

  assert.equal(authority.step(0).ok, true);
  tick = 1;
  authority.setLearningEligibility('vehicle:hero:0', true);

  const takeManual = press('KeyK');
  assert.equal(takeManual.transitions[0].action, 'TAKE_MANUAL');
  assert.equal(takeManual.transitions[0].fromMode, 'AUTO');
  assert.equal(takeManual.transitions[0].toMode, 'MANUAL');
  assert.equal(takeManual.openedSegments[0].mode, 'MANUAL');
  assert.equal(takeManual.openedSegments[0].learningEligible, false);

  const returnAuto = press('Digit1');
  assert.equal(returnAuto.transitions[0].fromMode, 'MANUAL');
  assert.equal(returnAuto.transitions[0].toMode, 'AUTO');
  assert.equal(returnAuto.closedSegments[0].closeReason, 'RETURN_TO_AUTO');
  assert.equal(returnAuto.openedSegments.length, 0);

  const requestLearning = press('KeyN');
  assert.equal(requestLearning.transitions[0].fromMode, 'AUTO');
  assert.equal(requestLearning.transitions[0].toMode, 'LEARNING');
  assert.equal(requestLearning.openedSegments[0].mode, 'LEARNING');
  assert.equal(requestLearning.openedSegments[0].learningEligible, true);

  const leaveLearning = press('Digit2');
  assert.equal(leaveLearning.transitions[0].fromMode, 'LEARNING');
  assert.equal(leaveLearning.transitions[0].toMode, 'MANUAL');
  assert.equal(leaveLearning.closedSegments[0].closeReason, 'MODE_CHANGE');
  assert.equal(leaveLearning.closedSegments[0].learningEligible, true);
  assert.equal(leaveLearning.openedSegments[0].mode, 'MANUAL');
  assert.equal(leaveLearning.openedSegments[0].learningEligible, false);

  const manualToLearning = press('KeyN');
  assert.equal(manualToLearning.transitions[0].fromMode, 'MANUAL');
  assert.equal(manualToLearning.transitions[0].toMode, 'LEARNING');
  assert.equal(manualToLearning.closedSegments[0].closeReason, 'MODE_CHANGE');
  assert.equal(manualToLearning.closedSegments[0].learningEligible, false);
  assert.equal(manualToLearning.openedSegments[0].learningEligible, true);

  const learningToAuto = press('Digit1');
  assert.equal(learningToAuto.transitions[0].fromMode, 'LEARNING');
  assert.equal(learningToAuto.transitions[0].toMode, 'AUTO');
  assert.equal(learningToAuto.closedSegments[0].closeReason, 'RETURN_TO_AUTO');
  assert.equal(learningToAuto.openedSegments.length, 0);

  assert.equal(authority.getVehicle('vehicle:hero:0').mode, 'AUTO');
  assert.equal(authority.openSegments().length, 0);
});

/* -------------------------------------------------------------------------- */
/* Persistence through the repository settings store                          */
/* -------------------------------------------------------------------------- */

function spyRepository(repository) {
  const spy = {
    putCalls: 0,
    writes: [],
    get state() {
      return repository.state;
    },
    get role() {
      return repository.role;
    },
    get schemaVersion() {
      return repository.schemaVersion;
    },
    get reason() {
      return repository.reason;
    },
    open() {
      return repository.open();
    },
    claim() {
      return repository.claim();
    },
    get(...args) {
      return repository.get(...args);
    },
    put(store, record) {
      spy.putCalls += 1;
      spy.writes.push({ store, record: canonicalClone(record) });
      return repository.put(store, record);
    },
    dispose() {
      return repository.dispose();
    },
  };
  return spy;
}

test('settings persist through the repository settings store, survive reload and stay isolated', async () => {
  const adapter = createMemoryStorageAdapter();
  const seedRepository = createPersistenceRepository({ adapter });
  assert.equal((await seedRepository.open()).ok, true);
  const seedClaim = await seedRepository.claim();
  assert.equal(seedClaim.ok, true);
  assert.equal(seedClaim.role, 'WRITER');

  const seeded = [
    ['profiles', { versionId: 'profile-version:v1', profileId: 'profile:p1', body: { value: 1 } }],
    ['profileActivations', { profileId: 'profile:p1', versionId: 'profile-version:v1', sequence: 1 }],
    ['progress', { recordId: 'progress:p1', sessionId: 'session:1', status: 'ACTIVE', body: { xp: 7 } }],
  ];
  for (const [store, record] of seeded) {
    const put = await seedRepository.put(store, record);
    assert.equal(put.status, 'COMMITTED', store);
  }
  const isolatedStores = ['profiles', 'profileActivations', 'progress', 'segments', 'scenarios', 'checkpoints'];
  const before = new Map();
  for (const store of isolatedStores) before.set(store, await seedRepository.getAll(store));
  assert.deepEqual(before.get('profiles').length, 1);
  assert.deepEqual(before.get('progress').length, 1);
  await seedRepository.dispose();

  const repository = createPersistenceRepository({ adapter });
  const spy = spyRepository(repository);
  const service = createSettingsService({ repository: spy });
  const events = [];
  const unsubscribe = service.subscribe((event) => events.push(event));

  const loaded = await service.init();
  assert.equal(loaded.ok, true);
  assert.equal(loaded.code, SETTINGS_REASONS.DEFAULTS);
  assert.equal(loaded.settingsSource, SETTINGS_SOURCES.DEFAULTS);
  assert.equal(service.version, 1);
  assert.equal(spy.putCalls, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'LOAD');
  const readInitial = service.read();
  assert.equal(readInitial.settingsSource, SETTINGS_SOURCES.DEFAULTS);
  assert.equal(readInitial.storage.state, 'READY');
  assert.equal(readInitial.storage.role, 'WRITER');
  assert.equal(readInitial.storage.lastLoad.code, SETTINGS_REASONS.DEFAULTS);
  assert.equal(readInitial.actionRows.length, MODE_ACTIONS.length);
  assert.equal(readInitial.actionRows.find((row) => row.action === 'TAKE_MANUAL').keyLabel, 'E');
  assert.equal(readInitial.preferenceRows.find((row) => row.key === 'cameraMode').valueLabel, 'Chase');

  // No-op operations never write.
  let outcome = await service.remap('TAKE_MANUAL', 'KeyE');
  assert.equal(outcome.code, SETTINGS_REASONS.UNCHANGED);
  assert.equal(outcome.persisted, undefined);
  outcome = await service.setPreference('cameraMode', 0);
  assert.equal(outcome.code, SETTINGS_REASONS.UNCHANGED);
  outcome = await service.reset();
  assert.equal(outcome.code, SETTINGS_REASONS.UNCHANGED);
  assert.equal(spy.putCalls, 0);
  assert.equal(service.version, 1);

  // Real changes write once each and bump the monotonic version.
  outcome = await service.remap('TAKE_MANUAL', 'KeyK');
  assert.equal(outcome.ok, true);
  assert.equal(outcome.code, SETTINGS_REASONS.CHANGED);
  assert.equal(outcome.changed, true);
  assert.equal(outcome.version, 2);
  assert.equal(outcome.persisted, true);
  assert.equal(outcome.persistenceCode, SETTINGS_REASONS.SAVED);
  assert.equal(outcome.persistenceReason, null);
  assert.equal(outcome.settingsSource, SETTINGS_SOURCES.REPOSITORY);
  assert.equal(spy.putCalls, 1);
  assert.equal(spy.writes[0].store, 'settings');
  assert.equal(spy.writes[0].record.playerId, SETTINGS_PLAYER_ID);
  assert.equal(spy.writes[0].record.body.settingsVersion, 1);
  assert.equal(spy.writes[0].record.body.controlPreferences.version, 2);
  assert.equal(spy.writes[0].record.body.controlPreferences.bindings.TAKE_MANUAL, 'KeyK');
  assert.equal(events.filter((event) => event.kind === 'CHANGE').length, 1);

  outcome = await service.setPreference('cameraMode', 2);
  assert.equal(outcome.version, 3);
  assert.equal(outcome.persisted, true);
  assert.equal(spy.putCalls, 2);
  outcome = await service.cyclePreference('muted');
  assert.equal(outcome.version, 4);
  assert.equal(outcome.value, true);
  assert.equal(outcome.persisted, true);
  assert.equal(spy.putCalls, 3);
  outcome = await service.remap('TAKE_MANUAL', 'KeyM');
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, SETTINGS_REASONS.RESERVED_KEY_COLLISION);
  assert.equal(service.version, 4);
  assert.equal(spy.putCalls, 3);
  outcome = await service.remap('TAKE_MANUAL', 'KeyU');
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, SETTINGS_REASONS.DUPLICATE_BINDING);
  assert.equal(service.version, 4);
  assert.equal(spy.putCalls, 3);

  const storedRow = await repository.get('settings', SETTINGS_PLAYER_ID);
  assert.equal(storedRow.playerId, SETTINGS_PLAYER_ID);
  assert.equal(storedRow.body.controlPreferences.version, 4);
  assert.equal(storedRow.body.controlPreferences.bindings.TAKE_MANUAL, 'KeyK');
  assert.equal(storedRow.body.controlPreferences.preferences.cameraMode, 2);
  assert.equal(storedRow.body.controlPreferences.preferences.muted, true);

  for (const store of isolatedStores) {
    assertCanonicalEqual(
      await repository.getAll(store),
      before.get(store),
      `${store} must stay isolated from settings writes`,
    );
  }

  await service.dispose();
  unsubscribe();

  // Reload through a fresh repository on the same local storage.
  const reloadRepository = createPersistenceRepository({ adapter });
  const reloaded = createSettingsService({ repository: reloadRepository });
  const reloadEvents = [];
  reloaded.subscribe((event) => reloadEvents.push(event));
  const reloadInit = await reloaded.init();
  assert.equal(reloadInit.ok, true);
  assert.equal(reloadInit.code, SETTINGS_REASONS.LOADED);
  assert.equal(reloadInit.loadedFromRow, true);
  assert.equal(reloadInit.settingsSource, SETTINGS_SOURCES.REPOSITORY);
  assert.equal(reloadInit.version, 4);
  assert.equal(reloadEvents.length, 1);
  assert.equal(reloadEvents[0].kind, 'LOAD');
  const readReloaded = reloaded.read();
  assert.equal(readReloaded.settingsSource, SETTINGS_SOURCES.REPOSITORY);
  assert.equal(readReloaded.version, 4);
  assert.equal(readReloaded.controlPreferences.bindings.TAKE_MANUAL, 'KeyK');
  assert.equal(readReloaded.controlPreferences.preferences.cameraMode, 2);
  assert.equal(readReloaded.controlPreferences.preferences.muted, true);
  assert.equal(readReloaded.storage.role, 'WRITER');
  assert.equal(readReloaded.storage.lastLoad.code, SETTINGS_REASONS.LOADED);
  assert.equal(reloaded.resolveAction('KeyK'), 'TAKE_MANUAL');
  assert.equal(reloaded.resolveAction('KeyE'), null);

  // Reset on a changed profile writes defaults and bumps once; repeat is a no-op.
  const resetOutcome = await reloaded.reset();
  assert.equal(resetOutcome.changed, true);
  assert.equal(resetOutcome.version, 5);
  assert.equal(resetOutcome.persisted, true);
  assertCanonicalEqual(reloaded.bindings, DEFAULT_BINDINGS);
  assertCanonicalEqual(reloaded.preferences, DEFAULT_PREFERENCES);
  const storedDefaults = await reloadRepository.get('settings', SETTINGS_PLAYER_ID);
  assert.equal(storedDefaults.body.controlPreferences.version, 5);
  assertCanonicalEqual(storedDefaults.body.controlPreferences.bindings, DEFAULT_BINDINGS);
  assertCanonicalEqual(storedDefaults.body.controlPreferences.preferences, DEFAULT_PREFERENCES);
  const repeatReset = await reloaded.reset();
  assert.equal(repeatReset.ok, true);
  assert.equal(repeatReset.code, SETTINGS_REASONS.UNCHANGED);
  assert.equal(repeatReset.changed, false);
  assert.equal(reloaded.version, 5);
  await reloaded.dispose();
});

test('settings fail closed and report applied-not-saved when storage or Web Locks are unavailable', async () => {
  const bare = createSettingsService();
  const beforeInit = bare.read();
  assert.equal(beforeInit.settingsSource, SETTINGS_SOURCES.DEFAULTS);
  assert.equal(beforeInit.storage.state, 'UNOPENED');
  const bareLoad = await bare.init();
  assert.equal(bareLoad.ok, false);
  assert.equal(bareLoad.code, SETTINGS_REASONS.STORAGE_UNAVAILABLE);
  assert.equal(bareLoad.settingsSource, SETTINGS_SOURCES.DEFAULTS_UNAVAILABLE);
  const bareChange = await bare.remap('TAKE_MANUAL', 'KeyK');
  assert.equal(bareChange.ok, true);
  assert.equal(bareChange.changed, true);
  assert.equal(bareChange.version, 2);
  assert.equal(bareChange.persisted, false);
  assert.equal(bareChange.persistenceCode, SETTINGS_REASONS.NOT_SAVED);
  assert.equal(bareChange.persistenceReason, SETTINGS_REASONS.STORAGE_UNAVAILABLE);
  const bareRead = bare.read();
  assert.equal(bareRead.settingsSource, SETTINGS_SOURCES.DEFAULTS_UNAVAILABLE);
  assert.equal(bareRead.controlPreferences.bindings.TAKE_MANUAL, 'KeyK');
  assert.equal(bareRead.storage.state, 'UNAVAILABLE');
  assert.equal(bareRead.storage.lastSave.code, SETTINGS_REASONS.STORAGE_UNAVAILABLE);
  await bare.dispose();
  const disposedOutcome = await bare.remap('TAKE_MANUAL', 'KeyN');
  assert.equal(disposedOutcome.ok, false);
  assert.equal(disposedOutcome.code, SETTINGS_REASONS.DISPOSED);

  // No Web Locks: reads still work, but no writer role and no fake persistence.
  const memoryWithoutLocks = createMemoryStorageAdapter({ locks: null });
  const readOnlyRepository = createPersistenceRepository({ adapter: memoryWithoutLocks });
  const readOnlySettings = createSettingsService({ repository: readOnlyRepository });
  const readOnlyLoad = await readOnlySettings.init();
  assert.equal(readOnlyLoad.ok, true);
  assert.equal(readOnlyLoad.settingsSource, SETTINGS_SOURCES.DEFAULTS);
  const readOnlyStatus = readOnlySettings.status();
  assert.equal(readOnlyStatus.state, 'READY');
  assert.equal(readOnlyStatus.role, 'READ_ONLY');
  assert.equal(readOnlyStatus.code, 'WEB_LOCKS_UNAVAILABLE');
  const readOnlyChange = await readOnlySettings.setPreference('cameraMode', 4);
  assert.equal(readOnlyChange.ok, true);
  assert.equal(readOnlyChange.changed, true);
  assert.equal(readOnlyChange.version, 2);
  assert.equal(readOnlyChange.persisted, false);
  assert.equal(readOnlyChange.persistenceCode, SETTINGS_REASONS.NOT_SAVED);
  assert.equal(readOnlyChange.persistenceReason, 'WEB_LOCKS_UNAVAILABLE');
  assert.equal(readOnlyChange.saveResult.code, SETTINGS_REASONS.WRITER_REQUIRED);
  const readOnlyRead = readOnlySettings.read();
  assert.equal(readOnlyRead.controlPreferences.preferences.cameraMode, 4);
  assert.equal(readOnlyRead.storage.lastSave.code, 'WRITER_REQUIRED');
  assert.equal(readOnlyRead.storage.lastSave.reason, 'WEB_LOCKS_UNAVAILABLE');
  await readOnlySettings.dispose();

  const failingRepository = {
    open: async () => ({ ok: false, code: 'OPEN_FAILED', reason: 'OPEN_FAILED', message: 'IndexedDB unavailable' }),
    claim: async () => ({ ok: false, code: 'OPEN_FAILED' }),
    get: async () => undefined,
    put: async () => ({ ok: false, code: 'CLOSED' }),
  };
  const failing = createSettingsService({ repository: failingRepository });
  const failingLoad = await failing.init();
  assert.equal(failingLoad.ok, false);
  assert.equal(failingLoad.code, 'OPEN_FAILED');
  assert.equal(failingLoad.settingsSource, SETTINGS_SOURCES.DEFAULTS_UNAVAILABLE);
  assert.equal(failing.status().state, 'UNAVAILABLE');
  const failingChange = await failing.remap('TAKE_MANUAL', 'KeyK');
  assert.equal(failingChange.ok, true);
  assert.equal(failingChange.persisted, false);
  assert.equal(failingChange.persistenceReason, 'OPEN_FAILED');
  await failing.dispose();
});

/* -------------------------------------------------------------------------- */
/* Accessible settings dialog contract (fake DOM)                             */
/* -------------------------------------------------------------------------- */

test('settings dialog respects the panel accessibility contract, adds no global listeners and saves only real changes', async () => {
  const doc = createFakeDocument();
  const hostRef = {};
  const port = createFakePort(doc, hostRef);
  const host = createPanelHost({ document: doc, port });
  hostRef.host = host;
  const settings = createSettingsService();
  const settingsPanel = createSettingsPanel({ host, settings });
  const panel = settingsPanel.panel;

  assert.equal(settingsPanel.id, 'settings');
  assert.equal(panel.id, 'settings');
  assert.equal(panel.isOpen, false);
  assert.equal(panel.dialog.hidden, true);
  assert.equal(doc.globalListenerAdds, 0);

  const closedRefresh = panel.refresh(0);
  assert.equal(closedRefresh.code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(closedRefresh.reads, 0);
  assert.equal(closedRefresh.renders, 0);
  assert.equal(panel.stats().reads, 0);
  assert.equal(panel.stats().renders, 0);

  const opened = host.open('settings', { tick: 0 });
  assert.equal(opened.ok, true);
  assert.equal(opened.code, 'OPENED');
  assert.equal(opened.refresh.code, PANEL_REFRESH_CODES.REFRESHED);
  assert.equal(panel.isOpen, true);
  assert.equal(port.paused, true);
  assert.equal(doc.globalListenerAdds, 0);

  const dialog = panel.dialog;
  assert.equal(dialog.getAttribute('role'), 'dialog');
  assert.equal(dialog.getAttribute('aria-modal'), 'true');
  const title = doc.getElementById(dialog.getAttribute('aria-labelledby'));
  assert.equal(title.textContent, 'Settings');
  const description = doc.getElementById(dialog.getAttribute('aria-describedby'));
  assert.ok(description.textContent.includes('Persisted preferences'));
  assert.ok(description.textContent.includes('save only when values really change'));
  assert.ok(isAncestor(dialog, doc.activeElement), 'focus must enter the dialog');
  assert.equal(doc.activeElement, panel.closeButton);
  const buttons = collectElements(dialog, 'button');
  assert.ok(buttons.length >= 10);
  for (const button of buttons) {
    assert.equal(button.getAttribute('type'), 'button');
  }

  assert.equal(doc.getElementById('settings-key-TAKE_MANUAL').textContent, 'E');
  assert.equal(doc.getElementById('settings-key-REQUEST_LEARNING').textContent, 'U');
  assert.equal(doc.getElementById('settings-key-RETURN_TO_AUTO').textContent, 'Z');
  assert.equal(doc.getElementById('settings-key-LEAVE_LEARNING').textContent, 'Unbound');
  assert.equal(doc.getElementById('settings-pref-cameraMode').textContent, 'Chase');
  assert.equal(doc.getElementById('settings-pref-units').textContent, 'Metric (km/h, SI)');
  assert.equal(doc.getElementById('settings-pref-quality').textContent, 'Adaptive');
  assert.equal(doc.getElementById('settings-pref-weather').textContent, 'Dynamic');
  assert.equal(doc.getElementById('settings-pref-muted').textContent, 'On');
  const dialogText = collectText(dialog);
  assert.equal(/\bXP\b|penalt|pierdere|penaliz/i.test(dialogText), false, 'settings text must not promise XP loss or penalties');

  // Tab / Shift+Tab stay inside the dialog.
  for (let i = 0; i < 5; i++) {
    host.handleKey('Tab');
    assert.ok(isAncestor(dialog, doc.activeElement), 'Tab must remain trapped');
  }
  for (let i = 0; i < 5; i++) {
    host.handleKey('Tab', { shiftKey: true });
    assert.ok(isAncestor(dialog, doc.activeElement), 'Shift+Tab must remain trapped');
  }

  // Capture mode refuses reserved and duplicate keys without bumping/saving.
  doc.getElementById('settings-rebind-TAKE_MANUAL').click();
  assert.equal(settingsPanel.capturing(), true);
  assert.match(panel.status.textContent, /CAPTURING/);
  const refusedReserved = await settingsPanel.handleKey('KeyM');
  assert.equal(refusedReserved.ok, false);
  assert.equal(refusedReserved.code, SETTINGS_REASONS.RESERVED_KEY_COLLISION);
  assert.equal(settings.version, 1);
  assert.equal(panel.isOpen, true);
  assert.equal(settingsPanel.capturing(), false);
  assert.match(panel.status.textContent, /RESERVED_KEY_COLLISION/);
  assert.equal(doc.getElementById('settings-key-TAKE_MANUAL').textContent, 'E');
  assert.equal(panel.stats().renders, 1, 'refusal must not fabricate renders');

  doc.getElementById('settings-rebind-TAKE_MANUAL').click();
  const duplicate = await settingsPanel.handleKey('KeyU');
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, SETTINGS_REASONS.DUPLICATE_BINDING);
  assert.equal(settings.version, 1);
  assert.equal(doc.getElementById('settings-key-TAKE_MANUAL').textContent, 'E');

  doc.getElementById('settings-rebind-TAKE_MANUAL').click();
  const cancelled = settingsPanel.handleKey('ShiftLeft');
  assert.equal(cancelled, null, 'modifier-only key must keep capture active');
  assert.equal(settingsPanel.capturing(), true);
  const accepted = await settingsPanel.handleKey('KeyK');
  await flushMicrotasks();
  assert.equal(accepted.ok, true);
  assert.equal(accepted.code, 'SETTINGS_APPLIED_NOT_SAVED');
  assert.equal(accepted.persistenceCode, undefined);
  assert.equal(accepted.reason, SETTINGS_REASONS.STORAGE_UNAVAILABLE);
  assert.equal(accepted.version, 2);
  assert.equal(settings.version, 2);
  assert.equal(settings.bindings.TAKE_MANUAL, 'KeyK');
  assert.equal(doc.getElementById('settings-key-TAKE_MANUAL').textContent, 'K');
  assert.match(panel.status.textContent, /SETTINGS_APPLIED_NOT_SAVED/);
  assert.match(panel.status.textContent, /STORAGE_UNAVAILABLE/);
  assert.equal(panel.stats().renders, 1);

  // Direct refusal through the intent port surfaces the real code verbatim.
  const duplicateIntent = await panel.sendIntent('remap', { action: 'TAKE_MANUAL', keyCode: 'KeyU' });
  assert.equal(duplicateIntent.ok, false);
  assert.equal(duplicateIntent.code, SETTINGS_REASONS.DUPLICATE_BINDING);
  assert.equal(settings.version, 2);
  assert.match(panel.status.textContent, /DUPLICATE_BINDING/);

  // Preference cycle and reset update only label nodes from real outcomes.
  doc.getElementById('settings-cycle-cameraMode').click();
  await flushMicrotasks();
  assert.equal(settings.preferences.cameraMode, 1);
  assert.equal(settings.version, 3);
  assert.equal(doc.getElementById('settings-pref-cameraMode').textContent, 'Low chase');
  assert.match(panel.status.textContent, /SETTINGS_APPLIED_NOT_SAVED/);

  doc.getElementById('settings-reset').click();
  await flushMicrotasks();
  assert.equal(settings.version, 4);
  assertCanonicalEqual(settings.bindings, DEFAULT_BINDINGS);
  assertCanonicalEqual(settings.preferences, DEFAULT_PREFERENCES);
  assert.equal(doc.getElementById('settings-key-TAKE_MANUAL').textContent, 'E');
  assert.equal(doc.getElementById('settings-pref-cameraMode').textContent, 'Chase');

  doc.getElementById('settings-reset').click();
  await flushMicrotasks();
  assert.equal(settings.version, 4, 'reset with no real difference must not move version');
  assert.match(panel.status.textContent, /SETTINGS_UNCHANGED/);

  // Clear binding writes a real change; clearing an already-unbound action is a no-op.
  const clearButton = doc.getElementById('settings-clear-TAKE_MANUAL');
  assert.equal(clearButton.disabled, false);
  clearButton.click();
  await flushMicrotasks();
  assert.equal(settings.version, 5);
  assert.equal(settings.bindings.TAKE_MANUAL, null);
  assert.equal(doc.getElementById('settings-key-TAKE_MANUAL').textContent, 'Unbound');
  assert.equal(doc.getElementById('settings-clear-TAKE_MANUAL').disabled, true);
  const clearAgain = await panel.sendIntent('remap', { action: 'TAKE_MANUAL', keyCode: null });
  assert.equal(clearAgain.ok, true);
  assert.equal(clearAgain.code, 'SETTINGS_UNCHANGED');
  assert.equal(settings.version, 5);

  // Escape closes through the pause-focus port and restores prior pause state/focus.
  const closed = host.handleKey('Escape');
  assert.equal(closed, true);
  assert.equal(panel.isOpen, false);
  assert.equal(panel.lastCloseReason, PANEL_CLOSE_REASONS.ESCAPE);
  assert.equal(port.paused, false);
  assert.equal(panel.dialog.hidden, true);
  const afterClose = panel.refresh(24);
  assert.equal(afterClose.code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(afterClose.reads, 0);
  assert.equal(afterClose.renders, 0);
  assert.equal(panel.stats().renders, 1);
  assert.equal(panel.stats().reads, 1);
  assert.equal(doc.globalListenerAdds, 0);

  // Reopening while paused restores the exact paused mode on close.
  port.paused = true;
  const reopened = host.open('settings', { tick: 24 });
  assert.equal(reopened.ok, true);
  assert.equal(doc.getElementById('settings-key-TAKE_MANUAL').textContent, 'Unbound');
  assert.equal(doc.getElementById('settings-key-REQUEST_LEARNING').textContent, 'U');
  host.handleKey('Escape');
  assert.equal(panel.isOpen, false);
  assert.equal(port.paused, true);
  assert.equal(doc.globalListenerAdds, 0);

  settingsPanel.dispose();
  assert.equal(doc.globalListenerAdds, 0);
});
