/**
 * Deterministic tests for the accessible read-only panel foundation (PBI 336).
 *
 * Uses an in-memory fake DOM and explicit 120 Hz tick integers; no real DOM,
 * browser, wall clock, timers, network or unseeded randomness are involved.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PANEL_CLOSE_REASONS,
  PANEL_HOST_CODES,
  PANEL_INTENT_CODES,
  PANEL_REFRESH_CODES,
  PANEL_REFRESH_HZ,
  PANEL_REFRESH_TICKS,
  PANEL_TICK_HZ,
  createNativeButton,
  createPanelHost,
  projectionSignature,
} from '../src/ui/panels.js';
import { assertCanonicalEqual, canonicalJSON } from './helpers/index.mjs';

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
    if (key === 'type') this.type = text;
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

  append(...nodes) {
    for (const node of nodes) this.appendChild(node);
  }

  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index === -1) return node;
    this.children.splice(index, 1);
    if (isAncestor(node, this.ownerDocument.activeElement)) this.ownerDocument.activeElement = this.ownerDocument.body;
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
    }
    this.focusCalls++;
    this.ownerDocument.activeElement = this;
  }

  listenerCount() {
    let total = 0;
    for (const list of this.listeners.values()) total += list.length;
    return total;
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

function createRig(spec = {}) {
  const doc = createFakeDocument();
  const hostRef = {};
  const port = createFakePort(doc, hostRef);
  const host = createPanelHost({ document: doc, port });
  hostRef.host = host;
  const state = {
    projection: { value: 1, label: 'ready' },
    readCalls: 0,
    rendered: [],
  };
  const panel = host.createPanel({
    id: spec.id || 'probe',
    title: spec.title || 'Probe panel',
    description: spec.description || 'Read-only probe panel.',
    trigger: spec.trigger === undefined ? { label: 'Open probe', parent: doc.body } : spec.trigger,
    parent: doc.body,
    read:
      spec.read ||
      (() => {
        state.readCalls++;
        return state.projection;
      }),
    render:
      spec.render ||
      ((projection) => {
        state.rendered.push(projection);
      }),
    intents: spec.intents,
    closeOnAccepted: spec.closeOnAccepted,
    refreshTicks: spec.refreshTicks,
    initialFocus: spec.initialFocus,
  });
  return { doc, host, hostRef, port, panel, state };
}

function collectButtons(root) {
  const out = [];
  const walk = (node) => {
    if (String(node.tagName).toUpperCase() === 'BUTTON') out.push(node);
    for (const child of node.children || []) walk(child);
  };
  walk(root);
  return out;
}

test('panel foundation constants express the 10 Hz ceiling at 120 Hz', () => {
  assert.equal(PANEL_TICK_HZ, 120);
  assert.equal(PANEL_REFRESH_HZ, 10);
  assert.equal(PANEL_REFRESH_TICKS, 12);
  assert.equal(PANEL_TICK_HZ / PANEL_REFRESH_HZ, PANEL_REFRESH_TICKS);
  assert.equal(PANEL_REFRESH_CODES.SKIPPED_CLOSED, 'SKIPPED_CLOSED');
  assert.equal(PANEL_REFRESH_CODES.SKIPPED_UNCHANGED, 'SKIPPED_UNCHANGED');
  assert.equal(PANEL_CLOSE_REASONS.ESCAPE, 'ESCAPE');
  assert.equal(PANEL_HOST_CODES.OPENED, 'OPENED');
  assert.equal(PANEL_INTENT_CODES.UNKNOWN_INTENT, 'UNKNOWN_INTENT');
});

test('closed panel performs zero reads and renders and never grabs keys', () => {
  const { host, panel, state, port, doc } = createRig();
  assert.equal(panel.isOpen, false);
  assert.equal(panel.layer.hidden, true);
  assert.equal(panel.dialog.hidden, true);

  for (const outcome of [
    panel.refresh(0),
    panel.update(12),
    panel.refresh(),
    host.update(0),
    host.update(12),
  ]) {
    assert.equal(outcome.code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
    assert.equal(outcome.reads, 0);
    assert.equal(outcome.renders, 0);
  }
  assert.equal(state.readCalls, 0);
  assert.equal(state.rendered.length, 0);
  assert.equal(panel.stats().reads, 0);
  assert.equal(panel.stats().renders, 0);
  assert.equal(panel.stats().skippedClosed, 3);
  assert.equal(host.stats().skippedClosedUpdates, 2);

  assert.equal(host.handleKey('Escape'), false);
  assert.equal(host.handleKey('Tab'), false);
  assert.equal(host.handleKey('Tab', { shiftKey: true }), false);
  assert.equal(panel.sendIntent('takeover', {}).code, PANEL_HOST_CODES.PANEL_NOT_OPEN);
  assert.equal(panel.stats().intentRefusals, 1);
  assert.equal(port.calls.length, 0);
  assert.equal(doc.globalListenerAdds, 0);
});

test('open panel reads once immediately and refreshes at most every 12 ticks', () => {
  const { host, panel, state } = createRig();
  const opened = host.open('probe', { tick: 0 });
  assert.equal(opened.ok, true);
  assert.equal(opened.code, PANEL_HOST_CODES.OPENED);
  assert.equal(opened.refresh.code, PANEL_REFRESH_CODES.REFRESHED);
  assert.equal(opened.refresh.reads, 1);
  assert.equal(opened.refresh.renders, 1);
  assert.equal(opened.refresh.changed, true);
  assert.equal(panel.isOpen, true);
  assert.equal(panel.layer.hidden, false);
  assert.equal(panel.dialog.hidden, false);
  assert.equal(state.readCalls, 1);
  assert.equal(state.rendered.length, 1);

  const noTick = panel.refresh();
  assert.equal(noTick.code, PANEL_REFRESH_CODES.SKIPPED_THROTTLED);
  assert.equal(noTick.reads, 0);
  assert.equal(noTick.renders, 0);

  for (let tick = 1; tick < PANEL_REFRESH_TICKS; tick++) {
    const throttled = host.update(tick);
    assert.equal(throttled.code, PANEL_REFRESH_CODES.SKIPPED_THROTTLED, `tick ${tick} must be throttled`);
    assert.equal(throttled.reads, 0);
    assert.equal(throttled.renders, 0);
  }
  assert.equal(state.readCalls, 1);
  assert.equal(state.rendered.length, 1);

  const unchanged = host.update(12);
  assert.equal(unchanged.code, PANEL_REFRESH_CODES.SKIPPED_UNCHANGED);
  assert.equal(unchanged.reads, 1);
  assert.equal(unchanged.renders, 0);
  assert.equal(state.readCalls, 2);
  assert.equal(state.rendered.length, 1);
  assert.equal(panel.stats().unchanged, 1);

  assert.equal(host.update(23).code, PANEL_REFRESH_CODES.SKIPPED_THROTTLED);
  state.projection = { value: 2, label: 'ready' };
  const refreshed = host.update(24);
  assert.equal(refreshed.code, PANEL_REFRESH_CODES.REFRESHED);
  assert.equal(refreshed.reads, 1);
  assert.equal(refreshed.renders, 1);
  assert.equal(refreshed.changed, true);
  assert.equal(state.readCalls, 3);
  assert.equal(state.rendered.length, 2);
  assert.equal(state.rendered[1].value, 2);

  const backwards = host.update(23);
  assert.equal(backwards.code, PANEL_REFRESH_CODES.INVALID_TICK);
  assert.equal(backwards.reads, 0);
  assert.equal(backwards.renders, 0);
  assert.equal(panel.refresh(24.5).code, PANEL_REFRESH_CODES.INVALID_TICK);
  assert.equal(panel.refresh(-1).code, PANEL_REFRESH_CODES.INVALID_TICK);

  assert.equal(panel.close(PANEL_CLOSE_REASONS.HOST).code, PANEL_HOST_CODES.CLOSED);
  const closed = panel.refresh(100);
  assert.equal(closed.code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(closed.reads, 0);
  assert.equal(closed.renders, 0);
  assert.equal(state.readCalls, 3);
  assert.equal(state.rendered.length, 2);
  assert.equal(panel.stats().reads, 3);
  assert.equal(panel.stats().renders, 2);
});

test('refreshTicks cannot exceed 10 Hz and slower cadences stay bounded', () => {
  const { host, panel, state } = createRig({ refreshTicks: 24 });
  assert.equal(panel.refresh(0).code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(panel.open({ tick: 0 }).ok, true);
  state.projection = { value: 3 };
  assert.equal(host.update(12).reads, 0);
  assert.equal(host.update(23).code, PANEL_REFRESH_CODES.SKIPPED_THROTTLED);
  const due = host.update(24);
  assert.equal(due.code, PANEL_REFRESH_CODES.REFRESHED);
  assert.equal(state.rendered.length, 2);

  const doc = createFakeDocument();
  const hostRef = {};
  const strictHost = createPanelHost({ document: doc, port: createFakePort(doc, hostRef) });
  hostRef.host = strictHost;
  const base = {
    id: 'too-fast',
    title: 'Too fast',
    description: 'Refuse a cadence faster than 10 Hz.',
    read: () => ({ value: 1 }),
    render: () => {},
  };
  assert.throws(() => strictHost.createPanel({ ...base, refreshTicks: 11 }), RangeError);
  assert.throws(() => strictHost.createPanel({ ...base, refreshTicks: 1 }), RangeError);
  assert.throws(() => strictHost.createPanel({ ...base, refreshTicks: 6.5 }), RangeError);
  assert.equal(strictHost.createPanel({ ...base, refreshTicks: 12 }).id, 'too-fast');
});

test('focus enters the dialog, Tab/Shift+Tab stay trapped, Escape closes via port and restores focus', () => {
  const doc = createFakeDocument();
  const outside = doc.createElement('button');
  outside.id = 'outside-control';
  outside.setAttribute('type', 'button');
  outside.textContent = 'Outside';
  doc.body.appendChild(outside);
  outside.focus();
  assert.equal(doc.activeElement, outside);

  const hostRef = {};
  const port = createFakePort(doc, hostRef);
  const host = createPanelHost({ document: doc, port });
  hostRef.host = host;
  const panel = host.createPanel({
    id: 'focus-probe',
    title: 'Focus probe',
    description: 'Dialog trap and restore contract.',
    trigger: { label: 'Open focus probe', parent: doc.body },
    read: () => ({ ready: true }),
    render(projection, ui) {
      ui.clear();
      const first = ui.button('First action', { className: 'action-first' });
      first.setAttribute('data-render', 'first');
      const second = ui.button('Second action', { className: 'action-second' });
      second.setAttribute('data-render', 'second');
      ui.add(first);
      ui.add(second);
    },
  });

  const trigger = panel.trigger;
  assert.equal(trigger.tagName, 'BUTTON');
  assert.equal(trigger.getAttribute('type'), 'button');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(trigger.getAttribute('aria-controls'), panel.dialog.id);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  trigger.focus();
  assert.equal(doc.activeElement, trigger);
  trigger.click();
  assert.equal(panel.isOpen, true);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');

  assert.equal(panel.dialog.getAttribute('role'), 'dialog');
  assert.equal(panel.dialog.getAttribute('aria-modal'), 'true');
  const labelledBy = doc.getElementById(panel.dialog.getAttribute('aria-labelledby'));
  const describedBy = doc.getElementById(panel.dialog.getAttribute('aria-describedby'));
  assert.ok(labelledBy);
  assert.ok(describedBy);
  assert.equal(labelledBy.textContent, 'Focus probe');
  assert.equal(describedBy.textContent, 'Dialog trap and restore contract.');
  assert.equal(panel.dialog.hidden, false);
  assert.equal(panel.layer.hidden, false);

  const buttons = collectButtons(panel.dialog);
  assert.equal(buttons.length, 3, 'dialog contains the Close button and two rendered buttons');
  for (const button of buttons) assert.equal(button.getAttribute('type'), 'button');
  const first = buttons.find((button) => button.getAttribute('data-render') === 'first');
  const second = buttons.find((button) => button.getAttribute('data-render') === 'second');
  assert.ok(first);
  assert.ok(second);

  assert.equal(doc.activeElement, panel.closeButton);
  host.handleKey('Tab');
  assert.equal(doc.activeElement, first);
  host.handleKey('Tab');
  assert.equal(doc.activeElement, second);
  host.handleKey('Tab');
  assert.equal(doc.activeElement, panel.closeButton, 'Tab from the last control wraps inside the dialog');
  host.handleKey('Tab', { shiftKey: true });
  assert.equal(doc.activeElement, second, 'Shift+Tab from the first control wraps to the last');
  host.handleKey('Tab', { shiftKey: true });
  assert.equal(doc.activeElement, first);
  host.handleKey('Tab', { shiftKey: true });
  assert.equal(doc.activeElement, panel.closeButton);
  host.handleKey('Tab', { shiftKey: true });
  assert.equal(doc.activeElement, second);

  outside.focus();
  host.handleKey('Tab');
  assert.equal(doc.activeElement, panel.closeButton);

  const escapeCallsBefore = port.calls.filter((call) => call.type === 'escape').length;
  assert.equal(host.handleKey('Escape'), true);
  assert.equal(port.calls.filter((call) => call.type === 'escape').length, escapeCallsBefore + 1);
  assert.equal(panel.isOpen, false);
  assert.equal(panel.dialog.hidden, true);
  assert.equal(panel.layer.hidden, true);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(panel.lastCloseReason, PANEL_CLOSE_REASONS.ESCAPE);
  assert.equal(port.paused, false);
  assert.equal(doc.activeElement, trigger, 'focus returns to the previously focused trigger');
  const resume = port.calls.find((call) => call.type === 'resume');
  assert.equal(resume.panelId, 'focus-probe');
  assert.equal(resume.paused, false);

  const closed = panel.close(PANEL_CLOSE_REASONS.HOST);
  assert.equal(closed.ok, false);
  assert.equal(closed.code, PANEL_HOST_CODES.PANEL_NOT_OPEN);
});

test('initial focus failure is exposed while focus still lands on Close', () => {
  const { host, panel, doc } = createRig({
    id: 'focus-fallback',
    initialFocus() {
      const error = new Error('initial focus target missing');
      error.code = 'NO_FOCUS_TARGET';
      throw error;
    },
  });
  const opened = host.open('focus-fallback');
  assert.equal(opened.ok, true);
  assert.equal(opened.refresh.code, PANEL_REFRESH_CODES.REFRESHED);
  assert.equal(opened.focusError.reason, 'NO_FOCUS_TARGET');
  assert.equal(opened.focusError.message, 'initial focus target missing');
  assert.equal(doc.activeElement, panel.closeButton);
});

test('pause state is restored exactly whether the host was paused before opening', () => {
  const { host, port, panel, doc } = createRig();
  const trigger = panel.trigger;
  trigger.focus();
  port.paused = true;
  const opened = host.open('probe');
  assert.equal(opened.ok, true);
  assert.equal(port.paused, true);
  assert.equal(port.calls.at(-1).type, 'suspend');
  panel.closeButton.click();
  assert.equal(panel.isOpen, false);
  assert.equal(panel.lastCloseReason, PANEL_CLOSE_REASONS.CLOSE_BUTTON);
  assert.equal(port.paused, true);
  assert.equal(doc.activeElement, trigger);
});

test('intent ports are the only action path and real refusal codes surface verbatim', async () => {
  const doc = createFakeDocument();
  const hostRef = {};
  const port = createFakePort(doc, hostRef);
  const host = createPanelHost({ document: doc, port });
  hostRef.host = host;
  const projection = { vehicleId: 'taxi-1', health: 'BLOCKED' };
  const projectionBefore = canonicalJSON(projection);
  const seen = [];
  const panel = host.createPanel({
    id: 'intent-probe',
    title: 'Intent probe',
    description: 'Read-only actions routed through intent ports.',
    read: () => projection,
    render: () => {},
    intents: {
      takeover(payload) {
        seen.push(payload);
        return { ok: false, code: 'TAXI_BLOCKED', message: 'Vehicle is BLOCKED', vehicleId: payload.vehicleId };
      },
      select(payload) {
        seen.push(payload);
        return { ok: true, code: 'SELECTED', vehicleId: payload.vehicleId };
      },
      silent() {
        return undefined;
      },
      malformed() {
        return 'ACCEPTED';
      },
      refuseNoCode() {
        return { ok: false };
      },
      throws() {
        const error = new Error('port exploded');
        error.code = 'PORT_FAILURE';
        throw error;
      },
      asyncOk() {
        return Promise.resolve({ ok: true, code: 'QUEUED' });
      },
      asyncReject() {
        const error = new Error('disk full');
        error.code = 'STORAGE_FULL';
        return Promise.reject(error);
      },
    },
  });
  assert.equal(panel.open().ok, true);
  assert.equal(panel.status.getAttribute('data-empty'), 'true');

  const refusal = panel.sendIntent('takeover', { vehicleId: 'taxi-1' });
  assert.equal(refusal.ok, false);
  assert.equal(refusal.code, 'TAXI_BLOCKED');
  assert.equal(refusal.message, 'Vehicle is BLOCKED');
  assert.equal(refusal.vehicleId, 'taxi-1');
  assert.equal(refusal.intent, 'takeover');
  assert.equal(Object.isFrozen(refusal), true);
  assert.deepEqual(seen, [{ vehicleId: 'taxi-1' }]);
  assert.match(panel.status.textContent, /TAXI_BLOCKED/);
  assert.match(panel.status.textContent, /Vehicle is BLOCKED/);
  assert.equal(panel.status.getAttribute('data-empty'), 'false');
  assert.equal(panel.stats().intentRefusals, 1);
  assert.equal(panel.isOpen, true, 'a refusal keeps the panel open');

  const accepted = panel.sendIntent('select', { vehicleId: 'taxi-2' });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.code, 'SELECTED');
  assert.equal(accepted.vehicleId, 'taxi-2');

  assert.equal(panel.sendIntent('missing', {}).code, PANEL_INTENT_CODES.UNKNOWN_INTENT);
  assert.equal(panel.sendIntent('silent', {}).code, PANEL_INTENT_CODES.INTENT_RESULT_MISSING);
  assert.equal(panel.sendIntent('malformed', {}).code, PANEL_INTENT_CODES.INTENT_RESULT_INVALID);
  const noCode = panel.sendIntent('refuseNoCode', {});
  assert.equal(noCode.ok, false);
  assert.equal(noCode.code, PANEL_INTENT_CODES.INTENT_RESULT_INVALID);
  assert.match(noCode.message, /closed code/);

  const thrown = panel.sendIntent('throws', {});
  assert.equal(thrown.ok, false);
  assert.equal(thrown.code, PANEL_INTENT_CODES.INTENT_THREW);
  assert.equal(thrown.reason, 'PORT_FAILURE');
  assert.equal(thrown.message, 'port exploded');
  assert.match(panel.status.textContent, /PORT_FAILURE/);

  const asyncOk = await panel.sendIntent('asyncOk', {});
  assert.equal(asyncOk.ok, true);
  assert.equal(asyncOk.code, 'QUEUED');
  const rejected = await panel.sendIntent('asyncReject', {});
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, PANEL_INTENT_CODES.INTENT_REJECTED);
  assert.equal(rejected.reason, 'STORAGE_FULL');
  assert.equal(rejected.message, 'disk full');
  assert.match(panel.status.textContent, /STORAGE_FULL/);
  assert.equal(panel.isOpen, true, 'errors stay visible and do not fake success');

  assert.equal(canonicalJSON(projection), projectionBefore, 'projection data must stay untouched');
  assert.equal(panel.stats().intents, 9);
  assert.equal(panel.stats().intentRefusals, 7);

  const doc2 = createFakeDocument();
  const hostRef2 = {};
  const host2 = createPanelHost({ document: doc2, port: createFakePort(doc2, hostRef2) });
  hostRef2.host = host2;
  const accepting = host2.createPanel({
    id: 'close-on-accept',
    title: 'Close on accept',
    description: 'Only an accepted intent closes this panel.',
    trigger: false,
    read: () => ({ ready: true }),
    render: () => {},
    closeOnAccepted: true,
    intents: {
      go: () => ({ ok: true, code: 'DONE' }),
      refuse: () => ({ ok: false, code: 'NOT_ALLOWED' }),
    },
  });
  accepting.open();
  const refused = accepting.sendIntent('refuse', {});
  assert.equal(refused.code, 'NOT_ALLOWED');
  assert.equal(accepting.isOpen, true);
  const done = accepting.sendIntent('go', {});
  assert.equal(done.ok, true);
  assert.equal(done.code, 'DONE');
  assert.equal(accepting.isOpen, false);
  assert.equal(accepting.lastCloseReason, PANEL_CLOSE_REASONS.ACCEPTED_INTENT);
});

test('read and render failures expose real error codes and never fabricate data', () => {
  const doc = createFakeDocument();
  const hostRef = {};
  const host = createPanelHost({ document: doc, port: createFakePort(doc, hostRef) });
  hostRef.host = host;
  const readPanel = host.createPanel({
    id: 'read-error',
    title: 'Read error',
    description: 'Read model unavailable.',
    trigger: false,
    read() {
      const error = new Error('KPI read model unavailable');
      error.code = 'READ_MODEL_UNAVAILABLE';
      throw error;
    },
    render: () => {
      throw new Error('render must not run after a failed read');
    },
  });
  const opened = readPanel.open();
  assert.equal(opened.ok, true, 'the dialog opens so the real error can be shown');
  assert.equal(opened.refresh.code, PANEL_REFRESH_CODES.READ_FAILED);
  assert.equal(opened.refresh.reason, 'READ_MODEL_UNAVAILABLE');
  assert.equal(opened.refresh.message, 'KPI read model unavailable');
  assert.match(readPanel.status.textContent, /READ_FAILED/);
  assert.match(readPanel.status.textContent, /READ_MODEL_UNAVAILABLE/);
  assert.equal(readPanel.stats().reads, 1);
  assert.equal(readPanel.stats().renders, 0);
  assert.equal(readPanel.stats().readFailures, 1);

  const blocked = host.open('missing');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, PANEL_HOST_CODES.UNKNOWN_PANEL);
  readPanel.close(PANEL_CLOSE_REASONS.HOST);

  const renderPanel = host.createPanel({
    id: 'render-error',
    title: 'Render error',
    description: 'Renderer cannot draw the projection.',
    trigger: false,
    read: () => ({ value: 1 }),
    render() {
      const error = new Error('projection was not renderable');
      error.code = 'PROJECTION_INVALID';
      throw error;
    },
  });
  const second = host.open('render-error');
  assert.equal(second.ok, true);
  assert.equal(second.refresh.code, PANEL_REFRESH_CODES.RENDER_FAILED);
  assert.equal(second.refresh.reason, 'PROJECTION_INVALID');
  assert.equal(second.refresh.message, 'projection was not renderable');
  assert.match(renderPanel.status.textContent, /PROJECTION_INVALID/);
  assert.equal(renderPanel.stats().renders, 0);
  assert.equal(renderPanel.stats().renderFailures, 1);
});

test('spec validation, single-modal host, local listeners and disposal are enforced', () => {
  const doc = createFakeDocument();
  const hostRef = {};
  const port = createFakePort(doc, hostRef);
  const host = createPanelHost({ document: doc, port });
  hostRef.host = host;
  const base = {
    id: 'valid',
    title: 'Valid panel',
    description: 'Valid description.',
    read: () => ({ value: 1 }),
    render: () => {},
  };
  assert.throws(() => host.createPanel(null), TypeError);
  assert.throws(() => host.createPanel({ ...base, id: '' }), TypeError);
  assert.throws(() => host.createPanel({ ...base, id: 'bad id' }), TypeError);
  assert.throws(() => host.createPanel({ ...base, title: ' ' }), TypeError);
  assert.throws(() => host.createPanel({ ...base, description: '' }), TypeError);
  assert.throws(() => host.createPanel({ ...base, read: null }), TypeError);
  assert.throws(() => host.createPanel({ ...base, render: null }), TypeError);
  assert.throws(() => host.createPanel({ ...base, intents: { go: 1 } }), TypeError);
  assert.throws(() => host.createPanel({ ...base, initialFocus: 'close' }), TypeError);
  assert.throws(() => createPanelHost({ document: doc }), TypeError);
  assert.throws(() => createPanelHost({ document: doc, port: {} }), TypeError);
  assert.equal(typeof createNativeButton, 'function');
  const native = createNativeButton(doc, 'Native', { className: 'x', attributes: { 'aria-label': 'Native' } });
  assert.equal(native.getAttribute('type'), 'button');
  const guarded = createNativeButton(doc, 'Guarded', { attributes: { type: 'submit' } });
  assert.equal(guarded.getAttribute('type'), 'button');

  const first = host.createPanel({
    ...base,
    id: 'first',
    trigger: { label: 'First panel', parent: doc.body },
  });
  const second = host.createPanel({
    ...base,
    id: 'second',
    title: 'Second panel',
    trigger: { label: 'Second panel', parent: doc.body },
  });
  assert.throws(() => host.createPanel({ ...base, id: 'first' }), RangeError);
  assert.equal(host.isOpen('first'), false);
  assert.equal(host.open('absent').code, PANEL_HOST_CODES.UNKNOWN_PANEL);

  const firstOpen = host.open('first');
  assert.equal(firstOpen.ok, true);
  assert.equal(firstOpen.code, PANEL_HOST_CODES.OPENED);
  assert.equal(host.active, first);
  assert.equal(first.trigger.getAttribute('aria-expanded'), 'true');

  const already = host.open('first');
  assert.equal(already.ok, true);
  assert.equal(already.code, PANEL_HOST_CODES.PANEL_ALREADY_OPEN);
  assert.equal(already.opened, false);

  const blocked = host.open('second');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, PANEL_HOST_CODES.MODAL_ALREADY_OPEN);
  assert.equal(blocked.activePanelId, 'first');
  assert.equal(host.active, first);
  assert.equal(second.isOpen, false);
  assert.equal(second.dialog.hidden, true);

  assert.equal(doc.globalListenerAdds, 0);
  assert.equal(first.trigger.listenerCount(), 1);
  assert.equal(first.closeButton.listenerCount(), 1);

  const closed = host.close('first', PANEL_CLOSE_REASONS.HOST);
  assert.equal(closed.ok, true);
  assert.equal(closed.code, PANEL_HOST_CODES.CLOSED);
  assert.equal(closed.reason, PANEL_CLOSE_REASONS.HOST);
  assert.equal(closed.focusRestored, true);
  assert.equal(host.active, null);
  assert.equal(host.close('first').code, PANEL_HOST_CODES.PANEL_NOT_OPEN);
  assert.equal(host.close('absent').code, PANEL_HOST_CODES.UNKNOWN_PANEL);
  assert.equal(host.closeActive().code, PANEL_HOST_CODES.PANEL_NOT_OPEN);

  assert.equal(host.toggle('second').ok, true);
  assert.equal(host.isOpen('second'), true);
  const disposed = second.dispose();
  assert.equal(disposed.ok, true);
  assert.equal(disposed.code, 'DISPOSED');
  assert.equal(second.isOpen, false);
  assert.equal(second.layer.parentNode, null);
  assert.equal(second.trigger.parentNode, null);
  assert.equal(second.closeButton.listenerCount(), 0);
  assert.equal(second.trigger.listenerCount(), 0);
  assert.equal(host.isOpen('second'), false);
  assert.equal(host.open('second').code, PANEL_HOST_CODES.UNKNOWN_PANEL);
  assert.equal(doc.globalListenerAdds, 0);

  host.dispose();
  assert.equal(first.layer.parentNode, null);
  assert.equal(first.trigger.parentNode, null);
  assert.equal(first.closeButton.listenerCount(), 0);
  assert.deepEqual(host.stats().panelIds, []);
});

test('projection signatures are canonical and the same tick scenario is deterministic', () => {
  assert.equal(projectionSignature({ b: 1, a: [2, 1] }), projectionSignature({ a: [2, 1], b: 1 }));
  assert.notEqual(projectionSignature({ a: 1 }), projectionSignature({ a: 2 }));
  assert.equal(projectionSignature({ a: [1, 2] }), '{"a":[1,2]}');
  assert.equal(projectionSignature({ bad: Number.NaN }), null);

  const run = () => {
    const { host, panel, state, port } = createRig({
      intents: {
        ping: (payload) => ({ ok: true, code: 'PONG', value: payload.value }),
      },
    });
    const outcomes = [];
    outcomes.push(host.open('probe', { tick: 0 }).code);
    outcomes.push(host.update(6).code);
    state.projection = { value: 2, label: 'changed' };
    outcomes.push(host.update(12).code);
    outcomes.push(panel.sendIntent('ping', { value: 2 }).code);
    outcomes.push(host.update(24).code);
    outcomes.push(host.handleKey('Escape'));
    outcomes.push(panel.lastCloseReason);
    return {
      outcomes,
      stats: {
        reads: panel.stats().reads,
        renders: panel.stats().renders,
        unchanged: panel.stats().unchanged,
        intents: panel.stats().intents,
        closes: panel.stats().closes,
      },
      portPaused: port.paused,
      rendered: state.rendered,
      statsHost: host.stats(),
    };
  };
  const first = run();
  const second = run();
  assertCanonicalEqual(first, second);
  assert.deepEqual(first.outcomes, [
    PANEL_HOST_CODES.OPENED,
    PANEL_REFRESH_CODES.SKIPPED_THROTTLED,
    PANEL_REFRESH_CODES.REFRESHED,
    'PONG',
    PANEL_REFRESH_CODES.SKIPPED_UNCHANGED,
    true,
    PANEL_CLOSE_REASONS.ESCAPE,
  ]);
  assert.equal(first.stats.reads, 3);
  assert.equal(first.stats.renders, 2);
  assert.equal(first.stats.unchanged, 1);
  assert.equal(first.portPaused, false);
});
