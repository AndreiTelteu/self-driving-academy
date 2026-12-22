/**
 * SHUTO / EDENFALL — accessible read-only panel foundation.
 *
 * Responsibility: build native trigger buttons and `role="dialog"` shells with
 *   ARIA labelling, focus entry/trap/restoration, Escape routed through the
 *   host pause-focus port, and an open-only refresh gate capped at 10 Hz
 *   (every 12 fixed ticks at 120 Hz).
 * Invariants: panels add no `window`/`document` listeners and no globals; they
 *   never use timers, wall clocks or random sources; closed panels do zero
 *   reads and renders; projections come from `read()` and are rendered
 *   read-only; actions travel through intent ports that expose real result and
 *   refusal codes without owning domain state.
 * Contract: createPanelHost({ document?, port }) -> host
 *   host = { createPanel(spec), open(id, opts?), close(id, reason?),
 *            closeActive(reason?), toggle(id, opts?), isOpen(id), active,
 *            handleKey(code, event?), update(tick), stats(), dispose() }
 *   spec = { id, title, description, read(), render(projection, ui),
 *            intents?, refreshTicks?, closeOnAccepted?, trigger?, parent?,
 *            initialFocus? }
 *   host options may include `decorate(panel, phase)` for a browser-only
 *   visual layer (phases: 'mount' | 'open' | 'render'); it never changes
 *   reads/renders and is skipped when absent (fake-DOM tests use no decorator).
 *   port = { suspendForPanel(panel), resumeAfterPanel(token, closeInfo?),
 *            restoreFocus(element), escape(panel) }
 *   closeInfo = { panelId, reason } (extra argument; ports may ignore it)
 *   refresh outcome = { code, reads, renders, changed, tick?, reason?, message? }
 *   intent outcome = { ok, code, intent, message?, ...domain fields }
 */

export const PANEL_TICK_HZ = 120;
export const PANEL_REFRESH_HZ = 10;
/** 120 Hz / 10 Hz = 12 fixed ticks; never refresh faster while open. */
export const PANEL_REFRESH_TICKS = 12;
export const PANEL_REFRESH_INTERVAL_MS = 100;

export const PANEL_REFRESH_CODES = Object.freeze({
  REFRESHED: 'REFRESHED',
  SKIPPED_CLOSED: 'SKIPPED_CLOSED',
  SKIPPED_UNCHANGED: 'SKIPPED_UNCHANGED',
  SKIPPED_THROTTLED: 'SKIPPED_THROTTLED',
  READ_FAILED: 'READ_FAILED',
  RENDER_FAILED: 'RENDER_FAILED',
  INVALID_TICK: 'INVALID_TICK',
});

export const PANEL_HOST_CODES = Object.freeze({
  OPENED: 'OPENED',
  CLOSED: 'CLOSED',
  UNKNOWN_PANEL: 'UNKNOWN_PANEL',
  PANEL_NOT_OPEN: 'PANEL_NOT_OPEN',
  PANEL_ALREADY_OPEN: 'PANEL_ALREADY_OPEN',
  MODAL_ALREADY_OPEN: 'MODAL_ALREADY_OPEN',
  HOST_SUSPEND_FAILED: 'HOST_SUSPEND_FAILED',
  INVALID_TICK: 'INVALID_TICK',
});

export const PANEL_CLOSE_REASONS = Object.freeze({
  ESCAPE: 'ESCAPE',
  CLOSE_BUTTON: 'CLOSE_BUTTON',
  TRIGGER: 'TRIGGER',
  HOST: 'HOST',
  ACCEPTED_INTENT: 'ACCEPTED_INTENT',
  DISPOSE: 'DISPOSE',
});

export const PANEL_INTENT_CODES = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  REFUSED: 'REFUSED',
  UNKNOWN_INTENT: 'UNKNOWN_INTENT',
  INTENT_RESULT_MISSING: 'INTENT_RESULT_MISSING',
  INTENT_RESULT_INVALID: 'INTENT_RESULT_INVALID',
  INTENT_THREW: 'INTENT_THREW',
  INTENT_REJECTED: 'INTENT_REJECTED',
});

const TITLE_SUFFIX = '-title';
const DESC_SUFFIX = '-desc';
const STATUS_SUFFIX = '-status';
const DIALOG_SUFFIX = '-dialog';

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function errorDetails(error) {
  if (error && typeof error === 'object') {
    const reason = typeof error.code === 'string' && error.code ? error.code : null;
    const message = typeof error.message === 'string' && error.message ? error.message : String(error);
    return { reason, message };
  }
  return { reason: null, message: String(error) };
}

function freezeOutcome(outcome) {
  return Object.freeze(outcome);
}

/**
 * Deterministic signature used only to skip unchanged renders. Returns null
 * for values that cannot be compared canonically (the panel then renders).
 */
export function projectionSignature(value) {
  const stack = [];
  function encode(node) {
    if (node === null) return 'null';
    const type = typeof node;
    if (type === 'number') {
      if (!Number.isFinite(node)) throw new TypeError('non-finite number');
      return Object.is(node, -0) ? '0' : JSON.stringify(node);
    }
    if (type === 'string' || type === 'boolean') return JSON.stringify(node);
    if (type === 'undefined') return 'undefined';
    if (type !== 'object') throw new TypeError(`unsupported ${type}`);
    if (stack.includes(node)) throw new TypeError('cyclic projection');
    stack.push(node);
    try {
      if (Array.isArray(node)) return `[${node.map(encode).join(',')}]`;
      const keys = Object.keys(node).sort();
      return `{${keys.map((key) => `${JSON.stringify(key)}:${encode(node[key])}`).join(',')}}`;
    } finally {
      stack.pop();
    }
  }
  try {
    return encode(value);
  } catch {
    return null;
  }
}

/**
 * Native button primitive: always `type="button"` so no panel can submit.
 */
export function createNativeButton(doc, label, options = {}) {
  if (!doc || typeof doc.createElement !== 'function') throw new TypeError('createNativeButton requires a document');
  const button = doc.createElement('button');
  button.setAttribute('type', 'button');
  button.textContent = String(label ?? '');
  if (options.id) button.id = String(options.id);
  if (options.className) button.className = String(options.className);
  if (options.disabled) button.disabled = true;
  if (options.ariaLabel) button.setAttribute('aria-label', String(options.ariaLabel));
  if (options.attributes) {
    for (const [name, value] of Object.entries(options.attributes)) {
      if (String(name).toLowerCase() === 'type') continue;
      if (value !== undefined && value !== null && value !== false) button.setAttribute(name, String(value));
    }
  }
  // Never allow a panel to create a submit/reset button.
  button.setAttribute('type', 'button');
  return button;
}

function isFocusable(node) {
  if (!node || node.hidden || node.disabled) return false;
  const tag = String(node.tagName || '').toUpperCase();
  if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return true;
  if (tag === 'A' && node.hasAttribute && node.hasAttribute('href')) return true;
  if (typeof node.getAttribute === 'function') {
    const tabindex = node.getAttribute('tabindex');
    if (tabindex !== null && tabindex !== undefined) {
      const parsed = Number(tabindex);
      if (Number.isFinite(parsed) && parsed >= 0) return true;
    }
  }
  return false;
}

function collectFocusable(root) {
  const found = [];
  const walk = (node) => {
    for (const child of node.children || []) {
      if (child.hidden) continue;
      if (isFocusable(child)) found.push(child);
      if (child.children && child.children.length) walk(child);
    }
  };
  walk(root);
  return found;
}

function isInside(root, node) {
  let cursor = node;
  while (cursor) {
    if (cursor === root) return true;
    cursor = cursor.parentNode || null;
  }
  return false;
}

function validTick(tick) {
  return Number.isInteger(tick) && tick >= 0;
}

function formatFailure(outcome) {
  const parts = [outcome.code];
  if (outcome.reason) parts.push(outcome.reason);
  if (outcome.message) parts.push(outcome.message);
  return parts.join(' — ');
}

function formatIntentResult(result) {
  const head = result.reason && result.reason !== result.code ? `${result.code} [${result.reason}]` : result.code;
  return result.message ? `${head}: ${result.message}` : head;
}

function normalizeIntentResult(name, raw) {
  if (raw === undefined || raw === null) {
    return {
      ok: false,
      code: PANEL_INTENT_CODES.INTENT_RESULT_MISSING,
      intent: name,
      message: `Intent "${name}" returned no result`,
    };
  }
  if (typeof raw !== 'object' || typeof raw.ok !== 'boolean') {
    return {
      ok: false,
      code: PANEL_INTENT_CODES.INTENT_RESULT_INVALID,
      intent: name,
      message: `Intent "${name}" must resolve to { ok: boolean, code?, message? }`,
    };
  }
  let code = nonEmptyString(raw.code) ? raw.code : null;
  if (!code && raw.ok) code = PANEL_INTENT_CODES.ACCEPTED;
  if (!code) {
    return {
      ...raw,
      ok: false,
      code: PANEL_INTENT_CODES.INTENT_RESULT_INVALID,
      intent: name,
      message: typeof raw.message === 'string' && raw.message
        ? raw.message
        : `Intent "${name}" refusal must include a closed code`,
    };
  }
  const message = typeof raw.message === 'string' ? raw.message : '';
  return { ...raw, ok: raw.ok, code, message, intent: name };
}

function intentErrorOutcome(name, code, error) {
  const details = errorDetails(error);
  return { ok: false, code, intent: name, reason: details.reason, message: details.message };
}

export function createPanelHost(options = {}) {
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.createElement !== 'function' || !doc.body) {
    throw new TypeError('createPanelHost requires a document with a body');
  }
  const port = options.port;
  if (
    !port ||
    typeof port.suspendForPanel !== 'function' ||
    typeof port.resumeAfterPanel !== 'function' ||
    typeof port.restoreFocus !== 'function' ||
    typeof port.escape !== 'function'
  ) {
    throw new TypeError('createPanelHost requires a pause-focus port { suspendForPanel, resumeAfterPanel, restoreFocus, escape }');
  }
  if (options.decorate !== undefined && typeof options.decorate !== 'function') {
    throw new TypeError('panel host decorate hook must be a function when provided');
  }
  const decorate = options.decorate || null;
  function decoratePanel(panelRef, phase) {
    if (!decorate) return;
    try {
      decorate(panelRef, phase);
    } catch {
      // Visual-only hook: a decorator failure must never affect panel logic.
    }
  }

  const panels = new Map();
  const hostStats = {
    opens: 0,
    closes: 0,
    refusedOpens: 0,
    escapeRequests: 0,
    skippedClosedUpdates: 0,
  };
  let activePanel = null;

  function getPanel(id) {
    return typeof id === 'string' ? panels.get(id) : undefined;
  }

  function open(id, openOptions = {}) {
    if (openOptions !== null && typeof openOptions !== 'object') throw new TypeError('open options must be an object');
    const panel = getPanel(id);
    if (!panel) return freezeOutcome({ ok: false, code: PANEL_HOST_CODES.UNKNOWN_PANEL, panelId: id ?? null });
    if (activePanel) {
      if (activePanel === panel) {
        return freezeOutcome({ ok: true, code: PANEL_HOST_CODES.PANEL_ALREADY_OPEN, opened: false, panelId: id });
      }
      hostStats.refusedOpens++;
      return freezeOutcome({
        ok: false,
        code: PANEL_HOST_CODES.MODAL_ALREADY_OPEN,
        opened: false,
        panelId: id,
        activePanelId: activePanel.id,
      });
    }
    const tick = openOptions.tick;
    if (tick !== undefined && tick !== null && !validTick(tick)) {
      hostStats.refusedOpens++;
      return freezeOutcome({ ok: false, code: PANEL_HOST_CODES.INVALID_TICK, opened: false, panelId: id });
    }
    const opened = panel._open(openOptions);
    if (opened.ok) hostStats.opens++;
    else hostStats.refusedOpens++;
    return opened;
  }

  function close(id, reason = PANEL_CLOSE_REASONS.HOST) {
    const panel = getPanel(id);
    if (!panel) return freezeOutcome({ ok: false, code: PANEL_HOST_CODES.UNKNOWN_PANEL, panelId: id ?? null });
    if (!panel.isOpen) return freezeOutcome({ ok: false, code: PANEL_HOST_CODES.PANEL_NOT_OPEN, panelId: id });
    const outcome = panel._close(reason);
    if (outcome.ok) hostStats.closes++;
    return outcome;
  }

  function closeActive(reason = PANEL_CLOSE_REASONS.HOST) {
    if (!activePanel) return freezeOutcome({ ok: false, code: PANEL_HOST_CODES.PANEL_NOT_OPEN, panelId: null });
    return close(activePanel.id, reason);
  }

  function toggle(id, toggleOptions = {}) {
    const panel = getPanel(id);
    if (!panel) return freezeOutcome({ ok: false, code: PANEL_HOST_CODES.UNKNOWN_PANEL, panelId: id ?? null });
    if (panel.isOpen) return close(id, toggleOptions.reason || PANEL_CLOSE_REASONS.TRIGGER);
    return open(id, toggleOptions);
  }

  function handleKey(code, event = {}) {
    if (!activePanel) return false;
    const key = code || event.code || event.key;
    if (key === 'Escape') {
      hostStats.escapeRequests++;
      port.escape(activePanel);
      return true;
    }
    if (key === 'Tab') {
      activePanel._focusStep(Boolean(event && event.shiftKey));
      return true;
    }
    return false;
  }

  function update(tick) {
    if (!activePanel) {
      hostStats.skippedClosedUpdates++;
      return freezeOutcome({
        code: PANEL_REFRESH_CODES.SKIPPED_CLOSED,
        reads: 0,
        renders: 0,
        changed: false,
        tick: null,
      });
    }
    return activePanel.refresh(tick);
  }

  function createPanel(spec) {
    if (!spec || typeof spec !== 'object') throw new TypeError('panel spec must be an object');
    const id = spec.id;
    if (!nonEmptyString(id) || !/^[A-Za-z0-9_-]+$/.test(id)) {
      throw new TypeError('panel id must be a non-empty [A-Za-z0-9_-] string');
    }
    if (panels.has(id)) throw new RangeError(`panel "${id}" is already registered`);
    if (!nonEmptyString(spec.title)) throw new TypeError('panel title must be a non-empty string');
    if (!nonEmptyString(spec.description)) throw new TypeError('panel description must be a non-empty string');
    if (typeof spec.read !== 'function') throw new TypeError('panel read must be a function');
    if (typeof spec.render !== 'function') throw new TypeError('panel render must be a function');
    if (spec.refreshTicks !== undefined) {
      if (!Number.isInteger(spec.refreshTicks) || spec.refreshTicks < PANEL_REFRESH_TICKS) {
        throw new RangeError(`panel refreshTicks must be an integer >= ${PANEL_REFRESH_TICKS} (max 10 Hz)`);
      }
    }
    if (spec.initialFocus !== undefined && typeof spec.initialFocus !== 'function') {
      throw new TypeError('panel initialFocus must be a function');
    }
    const intents = {};
    if (spec.intents !== undefined) {
      if (spec.intents === null || typeof spec.intents !== 'object' || Array.isArray(spec.intents)) {
        throw new TypeError('panel intents must be an object of port functions');
      }
      for (const [name, fn] of Object.entries(spec.intents)) {
        if (typeof fn !== 'function') throw new TypeError(`intent port "${name}" must be a function`);
        intents[name] = fn;
      }
    }
    const parent = spec.parent || doc.body;
    if (!parent || typeof parent.appendChild !== 'function') throw new TypeError('panel parent must be a DOM element');
    const refreshTicks = spec.refreshTicks === undefined ? PANEL_REFRESH_TICKS : spec.refreshTicks;

    const titleId = `panel-${id}${TITLE_SUFFIX}`;
    const descId = `panel-${id}${DESC_SUFFIX}`;
    const statusId = `panel-${id}${STATUS_SUFFIX}`;
    const dialogId = `panel-${id}${DIALOG_SUFFIX}`;

    const layer = doc.createElement('div');
    layer.className = 'panel-layer';
    layer.setAttribute('data-panel-layer', id);
    layer.hidden = true;

    const dialog = doc.createElement('div');
    dialog.id = dialogId;
    dialog.className = 'panel-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', titleId);
    dialog.setAttribute('aria-describedby', descId);
    dialog.setAttribute('tabindex', '-1');
    dialog.setAttribute('data-panel-dialog', id);
    dialog.hidden = true;

    const header = doc.createElement('div');
    header.className = 'panel-header';
    const title = doc.createElement('h2');
    title.id = titleId;
    title.className = 'panel-title';
    title.textContent = spec.title;
    header.appendChild(title);

    const localListeners = [];
    const listen = (element, type, handler) => {
      if (!element || typeof element.addEventListener !== 'function') return;
      element.addEventListener(type, handler);
      localListeners.push([element, type, handler]);
    };

    const closeButton = createNativeButton(doc, 'Close', {
      className: 'panel-button panel-close',
      ariaLabel: `Close ${spec.title}`,
      attributes: { 'data-panel-close': id },
    });
    listen(closeButton, 'click', () => close(id, PANEL_CLOSE_REASONS.CLOSE_BUTTON));
    header.appendChild(closeButton);

    const description = doc.createElement('p');
    description.id = descId;
    description.className = 'panel-desc';
    description.textContent = spec.description;

    const status = doc.createElement('p');
    status.id = statusId;
    status.className = 'panel-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('data-empty', 'true');

    const body = doc.createElement('div');
    body.className = 'panel-body';
    body.setAttribute('data-panel-body', id);

    dialog.appendChild(header);
    dialog.appendChild(description);
    dialog.appendChild(status);
    dialog.appendChild(body);
    layer.appendChild(dialog);
    parent.appendChild(layer);

    let trigger = null;
    if (spec.trigger !== false) {
      const triggerSpec = typeof spec.trigger === 'string' ? { label: spec.trigger } : spec.trigger || {};
      trigger = createNativeButton(doc, triggerSpec.label || spec.title, {
        id: triggerSpec.id,
        className: `panel-trigger${triggerSpec.className ? ` ${triggerSpec.className}` : ''}`,
        attributes: {
          'aria-haspopup': 'dialog',
          'aria-controls': dialogId,
          'aria-expanded': 'false',
          'data-panel-trigger': id,
        },
      });
      listen(trigger, 'click', () => toggle(id, { reason: PANEL_CLOSE_REASONS.TRIGGER }));
      if (triggerSpec.parent) triggerSpec.parent.appendChild(trigger);
    }

    const state = {
      open: false,
      pauseToken: null,
      previousFocus: null,
      lastTick: null,
      hasRendered: false,
      initialReadDone: false,
      lastSignature: null,
      lastOutcome: null,
      lastCloseReason: null,
      disposed: false,
    };
    const stats = {
      reads: 0,
      renders: 0,
      skippedClosed: 0,
      skippedThrottled: 0,
      unchanged: 0,
      readFailures: 0,
      renderFailures: 0,
      opens: 0,
      closes: 0,
      intents: 0,
      intentRefusals: 0,
    };

    let panel;
    function setStatus(text) {
      const value = text === undefined || text === null ? '' : String(text);
      status.textContent = value;
      status.setAttribute('data-empty', value ? 'false' : 'true');
    }

    const ui = Object.freeze({
      doc,
      get panel() {
        return panel;
      },
      body,
      clear() {
        body.replaceChildren();
      },
      add(node) {
        body.appendChild(node);
        return node;
      },
      setStatus,
      createButton(label, buttonOptions = {}) {
        return createNativeButton(doc, label, buttonOptions);
      },
      button(label, buttonOptions = {}) {
        const button = createNativeButton(doc, label, buttonOptions);
        if (typeof buttonOptions.onClick === 'function') {
          listen(button, 'click', buttonOptions.onClick);
        }
        return button;
      },
      intentButton(label, intentName, payload, buttonOptions = {}) {
        const button = createNativeButton(doc, label, buttonOptions);
        listen(button, 'click', () => panel.sendIntent(intentName, payload));
        return button;
      },
      sendIntent(name, payload) {
        return panel.sendIntent(name, payload);
      },
      projection: null,
    });

    function uiFor(projection) {
      return Object.freeze({ ...ui, projection });
    }

    function outcome(code, counters = {}, extra = {}) {
      return freezeOutcome({
        code,
        reads: counters.reads || 0,
        renders: counters.renders || 0,
        changed: Boolean(counters.changed),
        ...extra,
      });
    }

    function refreshNow(tick) {
      stats.reads++;
      let projection;
      try {
        projection = spec.read({ tick, panel });
      } catch (error) {
        stats.readFailures++;
        const details = errorDetails(error);
        const failure = outcome(
          PANEL_REFRESH_CODES.READ_FAILED,
          { reads: 1, renders: 0 },
          { reason: details.reason, message: details.message, error, tick: tick ?? null, errorCode: PANEL_REFRESH_CODES.READ_FAILED },
        );
        state.lastOutcome = failure;
        setStatus(formatFailure(failure));
        return failure;
      }
      const signature = projectionSignature(projection);
      if (state.hasRendered && signature !== null && signature === state.lastSignature) {
        stats.unchanged++;
        if (tick !== undefined && tick !== null) state.lastTick = tick;
        state.lastOutcome = outcome(
          PANEL_REFRESH_CODES.SKIPPED_UNCHANGED,
          { reads: 1, renders: 0 },
          { tick: tick ?? null },
        );
        return state.lastOutcome;
      }
      try {
        spec.render(projection, uiFor(projection));
      } catch (error) {
        stats.renderFailures++;
        const details = errorDetails(error);
        const failure = outcome(
          PANEL_REFRESH_CODES.RENDER_FAILED,
          { reads: 1, renders: 0 },
          { reason: details.reason, message: details.message, error, tick: tick ?? null, errorCode: PANEL_REFRESH_CODES.RENDER_FAILED },
        );
        state.lastOutcome = failure;
        setStatus(formatFailure(failure));
        return failure;
      }
      decoratePanel(panel, 'render');
      stats.renders++;
      state.hasRendered = true;
      state.lastSignature = signature;
      if (tick !== undefined && tick !== null) state.lastTick = tick;
      state.lastOutcome = outcome(
        PANEL_REFRESH_CODES.REFRESHED,
        { reads: 1, renders: 1, changed: true },
        { tick: tick ?? null },
      );
      return state.lastOutcome;
    }

    function refresh(tick) {
      if (!state.open) {
        stats.skippedClosed++;
        return outcome(
          PANEL_REFRESH_CODES.SKIPPED_CLOSED,
          { reads: 0, renders: 0 },
          { tick: tick !== undefined && validTick(tick) ? tick : null },
        );
      }
      if (tick === undefined || tick === null) {
        if (state.initialReadDone) {
          stats.skippedThrottled++;
          return outcome(PANEL_REFRESH_CODES.SKIPPED_THROTTLED, { reads: 0, renders: 0 }, { tick: null });
        }
        return refreshNow(null);
      }
      if (!validTick(tick)) {
        return outcome(PANEL_REFRESH_CODES.INVALID_TICK, { reads: 0, renders: 0 }, {
          tick: typeof tick === 'number' && Number.isFinite(tick) ? tick : null,
          message: 'tick must be a non-negative integer on the 120 Hz cadence',
        });
      }
      if (state.lastTick !== null) {
        if (tick < state.lastTick) {
          return outcome(PANEL_REFRESH_CODES.INVALID_TICK, { reads: 0, renders: 0 }, {
            tick,
            message: `tick ${tick} is earlier than last refresh tick ${state.lastTick}`,
          });
        }
        if (tick - state.lastTick < refreshTicks) {
          stats.skippedThrottled++;
          return outcome(PANEL_REFRESH_CODES.SKIPPED_THROTTLED, { reads: 0, renders: 0 }, { tick });
        }
      }
      return refreshNow(tick);
    }

    function focusInitial() {
      let target = closeButton;
      let focusError = null;
      if (spec.initialFocus) {
        try {
          const candidate = spec.initialFocus(dialog, panel);
          if (candidate && isInside(dialog, candidate) && isFocusable(candidate)) target = candidate;
        } catch (error) {
          focusError = errorDetails(error);
        }
      }
      if (typeof target.focus === 'function') target.focus();
      if (doc.activeElement !== target && typeof dialog.focus === 'function') dialog.focus();
      return focusError;
    }

    function focusStep(backward) {
      const items = collectFocusable(dialog);
      if (!items.length) {
        if (typeof dialog.focus === 'function') dialog.focus();
        return;
      }
      const index = items.indexOf(doc.activeElement);
      const nextIndex = index === -1
        ? backward ? items.length - 1 : 0
        : (index + (backward ? -1 : 1) + items.length) % items.length;
      items[nextIndex].focus();
    }

    function openPanel(openOptions) {
      if (state.open) return freezeOutcome({ ok: true, code: PANEL_HOST_CODES.PANEL_ALREADY_OPEN, opened: false, panelId: id });
      if (state.disposed) throw new Error(`panel "${id}" is disposed`);
      const tick = openOptions.tick;
      const previousFocus = doc.activeElement || null;
      let pauseToken;
      try {
        pauseToken = port.suspendForPanel(panel);
      } catch (error) {
        const details = errorDetails(error);
        return freezeOutcome({
          ok: false,
          code: PANEL_HOST_CODES.HOST_SUSPEND_FAILED,
          opened: false,
          panelId: id,
          reason: details.reason,
          message: details.message,
        });
      }
      state.open = true;
      activePanel = panel;
      state.pauseToken = pauseToken;
      state.previousFocus = previousFocus;
      state.lastTick = tick === undefined || tick === null ? null : tick;
      state.hasRendered = false;
      state.initialReadDone = false;
      state.lastSignature = null;
      state.lastCloseReason = null;
      state.lastOutcome = null;
      stats.opens++;
      setStatus('');
      body.replaceChildren();
      layer.hidden = false;
      dialog.hidden = false;
      if (trigger) trigger.setAttribute('aria-expanded', 'true');
      const focusError = focusInitial();
      const refreshOutcome = refreshNow(tick === undefined || tick === null ? null : tick);
      decoratePanel(panel, 'open');
      state.initialReadDone = true;
      const openedOutcome = {
        ok: true,
        code: PANEL_HOST_CODES.OPENED,
        opened: true,
        panelId: id,
        refresh: refreshOutcome,
      };
      if (focusError) openedOutcome.focusError = focusError;
      return freezeOutcome(openedOutcome);
    }

    function closePanel(reason = PANEL_CLOSE_REASONS.HOST) {
      if (!state.open) return freezeOutcome({ ok: false, code: PANEL_HOST_CODES.PANEL_NOT_OPEN, panelId: id });
      layer.hidden = true;
      dialog.hidden = true;
      if (trigger) trigger.setAttribute('aria-expanded', 'false');
      state.open = false;
      stats.closes++;
      state.lastCloseReason = reason;
      if (activePanel === panel) activePanel = null;
      const token = state.pauseToken;
      state.pauseToken = null;
      const hostErrors = [];
      let focusRestored = false;
      try {
        port.resumeAfterPanel(token, { panelId: id, reason });
      } catch (error) {
        const details = errorDetails(error);
        hostErrors.push({ stage: 'resumeAfterPanel', reason: details.reason, message: details.message });
      }
      const prior = state.previousFocus;
      const target = prior && prior !== doc.body ? prior : trigger || prior;
      state.previousFocus = null;
      try {
        focusRestored = Boolean(port.restoreFocus(target));
      } catch (error) {
        const details = errorDetails(error);
        hostErrors.push({ stage: 'restoreFocus', reason: details.reason, message: details.message });
      }
      const result = {
        ok: true,
        code: PANEL_HOST_CODES.CLOSED,
        panelId: id,
        reason,
        focusRestored,
      };
      if (hostErrors.length) result.hostErrors = hostErrors;
      return freezeOutcome(result);
    }

    function finishIntent(name, rawResult) {
      const frozen = freezeOutcome(
        rawResult.intent === name ? rawResult : { ...rawResult, intent: name },
      );
      if (!frozen.ok) stats.intentRefusals++;
      setStatus(formatIntentResult(frozen));
      if (frozen.ok && spec.closeOnAccepted === true && state.open) {
        close(id, PANEL_CLOSE_REASONS.ACCEPTED_INTENT);
      }
      return frozen;
    }

    function sendIntent(name, payload) {
      stats.intents++;
      if (!state.open) {
        const closed = freezeOutcome({
          ok: false,
          code: PANEL_HOST_CODES.PANEL_NOT_OPEN,
          intent: String(name ?? ''),
          message: 'Panel is closed',
        });
        stats.intentRefusals++;
        return closed;
      }
      const portFn = intents[name];
      if (typeof portFn !== 'function') {
        const missing = freezeOutcome({
          ok: false,
          code: PANEL_INTENT_CODES.UNKNOWN_INTENT,
          intent: String(name ?? ''),
          message: `No intent port registered for "${String(name ?? '')}"`,
        });
        stats.intentRefusals++;
        setStatus(formatIntentResult(missing));
        return missing;
      }
      let raw;
      try {
        raw = portFn(payload);
      } catch (error) {
        const failed = freezeOutcome(intentErrorOutcome(name, PANEL_INTENT_CODES.INTENT_THREW, error));
        stats.intentRefusals++;
        setStatus(formatIntentResult(failed));
        return failed;
      }
      if (raw && typeof raw.then === 'function') {
        return Promise.resolve(raw).then(
          (value) => finishIntent(name, normalizeIntentResult(name, value)),
          (error) => finishIntent(name, intentErrorOutcome(name, PANEL_INTENT_CODES.INTENT_REJECTED, error)),
        );
      }
      return finishIntent(name, normalizeIntentResult(name, raw));
    }

    function dispose() {
      if (state.disposed) return freezeOutcome({ ok: true, code: 'ALREADY_DISPOSED', panelId: id });
      if (state.open) closePanel(PANEL_CLOSE_REASONS.DISPOSE);
      state.disposed = true;
      for (const [element, type, handler] of localListeners) {
        if (element && typeof element.removeEventListener === 'function') element.removeEventListener(type, handler);
      }
      localListeners.length = 0;
      body.replaceChildren();
      if (layer.parentNode && typeof layer.parentNode.removeChild === 'function') layer.parentNode.removeChild(layer);
      if (trigger && trigger.parentNode && typeof trigger.parentNode.removeChild === 'function') {
        trigger.parentNode.removeChild(trigger);
      }
      panels.delete(id);
      return freezeOutcome({ ok: true, code: 'DISPOSED', panelId: id });
    }

    panel = {
      id,
      title: spec.title,
      description: spec.description,
      dialog,
      layer,
      body,
      status,
      closeButton,
      trigger,
      get isOpen() {
        return state.open;
      },
      get lastCloseReason() {
        return state.lastCloseReason;
      },
      get lastOutcome() {
        return state.lastOutcome;
      },
      open(openOptions = {}) {
        return open(id, openOptions);
      },
      close(reason = PANEL_CLOSE_REASONS.HOST) {
        return close(id, reason);
      },
      toggle(toggleOptions = {}) {
        return toggle(id, toggleOptions);
      },
      refresh,
      update: refresh,
      focusStep,
      sendIntent,
      setStatus,
      stats() {
        return {
          id,
          open: state.open,
          ...stats,
          globalListeners: 0,
          lastOutcome: state.lastOutcome,
          lastCloseReason: state.lastCloseReason,
        };
      },
      dispose,
      _open: openPanel,
      _close: closePanel,
      _focusStep: focusStep,
    };
    panels.set(id, panel);
    decoratePanel(panel, 'mount');
    return panel;
  }

  function dispose() {
    for (const panel of [...panels.values()]) panel.dispose();
    panels.clear();
    activePanel = null;
    return true;
  }

  function stats() {
    return {
      activePanelId: activePanel ? activePanel.id : null,
      panelIds: [...panels.keys()],
      globalListeners: 0,
      ...hostStats,
    };
  }

  return {
    createPanel,
    open,
    close,
    closeActive,
    toggle,
    isOpen(id) {
      return Boolean(getPanel(id)?.isOpen);
    },
    get active() {
      return activePanel;
    },
    handleKey,
    update,
    stats,
    dispose,
  };
}
