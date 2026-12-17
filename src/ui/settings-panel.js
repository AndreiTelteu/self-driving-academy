/**
 * Accessible settings dialog (PBI 345).
 *
 * Responsibility: project the persisted settings service into native read-only
 * rows on the shared PBI 336 panel host: remappable mode action keys, persistent
 * preferences and reset. Remapping and preference changes travel only through
 * panel intent ports to the settings service; the dialog owns no game state and
 * adds no `window`/`document` listeners. While waiting for a capture key the
 * composition root forwards keys through `handleKey(code)`; Escape/Tab stay
 * with the panel host contract. Glance labels update only from real intent
 * outcomes (saved / applied-not-saved / refusal codes).
 *
 * Contract: createSettingsPanel({ host, settings }) -> {
 *   id, panel, capturing(), handleKey(code), cancelCapture(), dispose()
 * }
 */

import {
  keyLabelForCode,
  preferenceValueLabel,
  SETTINGS_HOTKEY,
} from '../core/settings.js';

export const SETTINGS_PANEL_ID = 'settings';

const MODIFIER_KEY_CODES = new Set([
  'MetaLeft', 'MetaRight', 'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight', 'ShiftLeft', 'ShiftRight',
  'Meta', 'Control', 'Alt', 'Shift', 'OSLeft', 'OSRight',
  'CapsLock', 'Fn', 'FnLock',
]);

function formatOutcomeForPanel(outcome, meta) {
  if (!outcome || outcome.ok !== true) {
    const code = (outcome && (outcome.code || outcome.reason)) || 'REFUSED';
    const reason = (outcome && outcome.reason) || code;
    let detail = reason;
    if (outcome && outcome.action) detail = `${outcome.action}: ${reason}`;
    else if (outcome && outcome.key) detail = `${outcome.key}: ${reason}`;
    return {
      ok: false,
      code,
      reason,
      message: `Refused (${detail})`,
      controlPreferences: outcome ? outcome.controlPreferences : undefined,
      version: outcome ? outcome.version : undefined,
    };
  }
  const version = outcome.version;
  const controlPreferences = outcome.controlPreferences;
  if (!outcome.changed) {
    return {
      ok: true,
      code: 'SETTINGS_UNCHANGED',
      reason: null,
      message: `No change — nothing saved (v${version})`,
      version,
      controlPreferences,
    };
  }
  const source = outcome.settingsSource;
  if (outcome.persisted) {
    return {
      ok: true,
      code: 'SETTINGS_SAVED',
      reason: null,
      message: `Saved (v${version})`,
      version,
      controlPreferences,
      settingsSource: source,
    };
  }
  const reason = outcome.persistenceReason || 'STORAGE_UNAVAILABLE';
  return {
    ok: true,
    code: 'SETTINGS_APPLIED_NOT_SAVED',
    reason,
    message: `Applied in this tab only — not saved (${reason})`,
    version,
    controlPreferences,
    settingsSource: source,
  };
}

export function createSettingsPanel(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('createSettingsPanel requires { host, settings }');
  }
  const { host, settings } = options;
  if (!host || typeof host.createPanel !== 'function') {
    throw new TypeError('createSettingsPanel requires a panel host (createPanel)');
  }
  if (!settings || typeof settings.read !== 'function' || typeof settings.remap !== 'function'
    || typeof settings.cyclePreference !== 'function' || typeof settings.reset !== 'function') {
    throw new TypeError('createSettingsPanel requires the settings service');
  }

  let captureAction = null;
  let captureLabel = null;
  let labelSync = null;
  let panel = null;

  function restoreRebindLabels() {
    if (!labelSync) return;
    for (const nodes of labelSync.actions.values()) {
      if (nodes.rebindButton) nodes.rebindButton.textContent = 'Rebind';
    }
  }

  function cancelCapture(updateStatus = true) {
    if (captureAction === null) return;
    captureAction = null;
    captureLabel = null;
    restoreRebindLabels();
    if (updateStatus && panel && panel.isOpen) panel.setStatus('Capture cancelled');
  }

  function applyOutcomeToLabels(result) {
    if (!result || !labelSync) return;
    const cp = result.controlPreferences;
    if (!cp || !cp.bindings || !cp.preferences) return;
    for (const [action, nodes] of labelSync.actions) {
      const keyCode = cp.bindings[action];
      nodes.keySpan.textContent = keyCode === null || keyCode === undefined
        ? 'Unbound'
        : keyLabelForCode(keyCode);
      nodes.clearButton.disabled = keyCode === null || keyCode === undefined;
    }
    for (const [key, nodes] of labelSync.prefs) {
      nodes.valueSpan.textContent = preferenceValueLabel(key, cp.preferences[key]);
    }
    if (labelSync.info) {
      const suffix = result.reason && result.reason !== result.code ? ` [${result.reason}]` : '';
      labelSync.info.textContent = `Version ${cp.version} · ${result.code}${suffix}`;
    }
  }

  function track(result) {
    if (result && typeof result.then === 'function') {
      result.then(applyOutcomeToLabels, () => {});
    } else {
      applyOutcomeToLabels(result);
    }
    return result;
  }

  function beginCapture(action, label) {
    if (!panel || !panel.isOpen) return;
    cancelCapture(false);
    captureAction = action;
    captureLabel = label;
    if (labelSync) {
      const nodes = labelSync.actions.get(action);
      if (nodes && nodes.rebindButton) nodes.rebindButton.textContent = 'Press a key…';
    }
    panel.setStatus(`CAPTURING ${action} — press a key (${label}); Esc closes`);
  }

  function submitRemap(action, keyCode) {
    cancelCapture(false);
    return track(panel.sendIntent('remap', { action, keyCode }));
  }

  function handleKey(code) {
    if (!panel || !panel.isOpen || captureAction === null) return null;
    if (typeof code !== 'string' || code.length === 0) return null;
    if (code === 'Escape') {
      cancelCapture(true);
      return null;
    }
    if (MODIFIER_KEY_CODES.has(code)) return null;
    const action = captureAction;
    return submitRemap(action, code);
  }

  function createRow(doc) {
    const row = doc.createElement('div');
    row.className = 'settings-row';
    return row;
  }

  function render(projection, ui) {
    const doc = ui.doc;
    captureAction = null;
    captureLabel = null;
    ui.clear();
    labelSync = { actions: new Map(), prefs: new Map(), info: null };
    if (!projection || !projection.controlPreferences) {
      ui.setStatus('Settings projection unavailable');
      return;
    }

    const actionTitle = doc.createElement('h3');
    actionTitle.className = 'settings-section-title';
    actionTitle.textContent = 'Mode action keys';
    ui.add(actionTitle);

    const actionHint = doc.createElement('p');
    actionHint.className = 'settings-hint';
    actionHint.textContent = 'Remap the abstract mode actions. Base keys (M, L, G, driving/menu keys and '
      + `${keyLabelForCode(SETTINGS_HOTKEY)} for Settings) stay reserved; duplicate keys are refused.`;
    ui.add(actionHint);

    for (const row of projection.actionRows) {
      const container = createRow(doc);
      const label = doc.createElement('span');
      label.className = 'settings-label';
      label.textContent = row.label;
      const keySpan = doc.createElement('b');
      keySpan.className = 'settings-key';
      keySpan.id = `settings-key-${row.action}`;
      keySpan.textContent = row.bound ? row.keyLabel : 'Unbound';
      label.appendChild(doc.createElement('span'))
        .textContent = ' — ';
      label.appendChild(keySpan);
      container.appendChild(label);

      const controls = doc.createElement('span');
      controls.className = 'settings-controls';
      const rebindButton = ui.button('Rebind', {
        id: `settings-rebind-${row.action}`,
        className: 'settings-button',
        onClick: () => beginCapture(row.action, row.label),
      });
      const clearButton = ui.button('Clear', {
        id: `settings-clear-${row.action}`,
        className: 'settings-button',
        disabled: !row.bound,
        onClick: () => {
          cancelCapture(false);
          track(panel.sendIntent('remap', { action: row.action, keyCode: null }));
        },
      });
      controls.appendChild(rebindButton);
      controls.appendChild(clearButton);
      container.appendChild(controls);
      ui.add(container);
      labelSync.actions.set(row.action, { keySpan, rebindButton, clearButton });
    }

    const prefTitle = doc.createElement('h3');
    prefTitle.className = 'settings-section-title';
    prefTitle.textContent = 'Preferences';
    ui.add(prefTitle);

    for (const row of projection.preferenceRows) {
      const container = createRow(doc);
      const label = doc.createElement('span');
      label.className = 'settings-label';
      label.textContent = row.label;
      const valueSpan = doc.createElement('b');
      valueSpan.className = 'settings-value';
      valueSpan.id = `settings-pref-${row.key}`;
      valueSpan.textContent = row.valueLabel;
      label.appendChild(doc.createElement('span')).textContent = ' — ';
      label.appendChild(valueSpan);
      container.appendChild(label);

      if (row.options.length > 1) {
        const controls = doc.createElement('span');
        controls.className = 'settings-controls';
        const cycleButton = ui.button('Change', {
          id: `settings-cycle-${row.key}`,
          className: 'settings-button',
          onClick: () => {
            cancelCapture(false);
            track(panel.sendIntent('cyclePreference', { key: row.key }));
          },
        });
        controls.appendChild(cycleButton);
        container.appendChild(controls);
      }
      ui.add(container);
      labelSync.prefs.set(row.key, { valueSpan });
    }

    const info = doc.createElement('p');
    info.className = 'settings-info';
    const storageRole = projection.storage && projection.storage.role && projection.storage.role !== 'NONE'
      ? `/${projection.storage.role}`
      : '';
    const storageState = projection.storage ? `${projection.storage.state}${storageRole}` : 'UNOPENED';
    info.textContent = `Version ${projection.version} · source ${projection.settingsSource} · storage ${storageState}`;
    ui.add(info);
    labelSync.info = info;

    const resetButton = ui.button('Reset to defaults', {
      id: 'settings-reset',
      className: 'settings-button settings-reset',
      onClick: () => {
        cancelCapture(false);
        track(panel.sendIntent('reset', {}));
      },
    });
    ui.add(resetButton);
  }

  const intents = {
    remap(payload) {
      const action = payload && payload.action;
      const keyCode = payload && Object.prototype.hasOwnProperty.call(payload, 'keyCode')
        ? payload.keyCode
        : null;
      return settings.remap(action, keyCode).then((outcome) => formatOutcomeForPanel(outcome, { action }));
    },
    cyclePreference(payload) {
      const key = payload && payload.key;
      return settings.cyclePreference(key).then((outcome) => formatOutcomeForPanel(outcome, { key }));
    },
    reset() {
      return settings.reset().then((outcome) => formatOutcomeForPanel(outcome, { reset: true }));
    },
  };

  panel = host.createPanel({
    id: SETTINGS_PANEL_ID,
    title: 'Settings',
    description: 'Persisted preferences and remappable mode actions. Changes save only when values really change.',
    trigger: false,
    read: () => settings.read(),
    render,
    intents,
  });

  return Object.freeze({
    id: SETTINGS_PANEL_ID,
    panel,
    capturing() {
      return Boolean(panel.isOpen && captureAction !== null);
    },
    captureLabel() {
      return captureLabel;
    },
    handleKey,
    cancelCapture() {
      cancelCapture(true);
    },
    dispose() {
      cancelCapture(false);
      return panel.dispose();
    },
  });
}
