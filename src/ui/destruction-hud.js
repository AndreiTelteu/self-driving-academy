/**
 * Accessible destruction feedback HUD (PBI 354).
 *
 * Projects the pure destruction feedback controller's short material/impact
 * status into a single `role="status"` strip: hidden until the first impact,
 * same text before/after audio unlock (missing gesture never hides or changes
 * the impact), no colour-only signalling, no XP-loss/penalty wording, zero
 * listeners, closed/inactive updates do zero reads and unchanged plans do zero
 * DOM writes.
 *
 * Exports: constants (`DESTRUCTION_HUD_VERSION`, `DESTRUCTION_HUD_ID`,
 * `DESTRUCTION_HUD_CODES`, `DESTRUCTION_HUD_FORBIDDEN_COPY`),
 * `isForbiddenDestructionCopy(text)`, `buildDestructionHudPlan(entry)`,
 * `createDestructionHud(options)`.
 */

export const DESTRUCTION_HUD_VERSION = '354-destruction-hud-v1';
export const DESTRUCTION_HUD_ID = 'destruction-feedback-hud';
export const DESTRUCTION_HUD_FORBIDDEN_COPY = Object.freeze([
  '-xp',
  'xp loss',
  'loss',
  'penalt',
  'negative xp',
]);
const FORBIDDEN_COPY_PATTERN = /-\s*xp|xp\s*loss|\bloss\b|penalt|negative\s+xp/i;

export const DESTRUCTION_HUD_CODES = Object.freeze({
  UPDATED: 'UPDATED',
  SKIPPED_UNCHANGED: 'SKIPPED_UNCHANGED',
  SKIPPED_CLOSED: 'SKIPPED_CLOSED',
  INVALID_TICK: 'INVALID_TICK',
  READ_FAILED: 'READ_FAILED',
  DISPOSED: 'DISPOSED',
});

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Object.freeze(value.map((item) => cloneFreeze(item)));
  const out = {};
  for (const key of Object.keys(value)) out[key] = cloneFreeze(value[key]);
  return Object.freeze(out);
}

function validTick(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function createNode(doc, tag, options = {}) {
  const node = doc.createElement(tag);
  if (options.id) node.id = options.id;
  if (options.className) node.className = options.className;
  if (options.text !== undefined) node.textContent = String(options.text);
  if (options.attrs) {
    for (const [name, value] of Object.entries(options.attrs)) {
      if (value !== undefined && value !== null && value !== false) node.setAttribute(name, String(value));
    }
  }
  return node;
}

export function isForbiddenDestructionCopy(text) {
  return typeof text === 'string' && FORBIDDEN_COPY_PATTERN.test(text);
}

/**
 * Build the accessible HUD plan from a feedback controller `hud()` entry.
 * Returns null when nothing is currently visible; otherwise a frozen plan with
 * verbatim material/impact/visual-effect text and non-colour attributes.
 */
export function buildDestructionHudPlan(entry) {
  if (!isPlainObject(entry) || entry.visible === false) return null;
  if (typeof entry.text !== 'string' || entry.text.length === 0) return null;
  const forbidden = isForbiddenDestructionCopy(entry.text);
  const text = forbidden ? 'visual effect: SHOCK_RING impact' : entry.text;
  return cloneFreeze({
    visible: true,
    text,
    eventId: typeof entry.eventId === 'string' ? entry.eventId : null,
    sequence: Number.isSafeInteger(entry.sequence) ? entry.sequence : 0,
    tick: Number.isSafeInteger(entry.tick) ? entry.tick : 0,
    expiresAtTick: Number.isSafeInteger(entry.expiresAtTick) ? entry.expiresAtTick : 0,
    material: typeof entry.material === 'string' ? entry.material : null,
    archetype: typeof entry.archetype === 'string' ? entry.archetype : null,
    intensity: typeof entry.intensity === 'number' ? entry.intensity : 0,
    light: entry.light === true,
    visualKind: typeof entry.visualKind === 'string' ? entry.visualKind : 'SHOCK_RING',
    audioState: typeof entry.audioState === 'string' ? entry.audioState : 'AWAITING_GESTURE',
    forbiddenCopy: forbidden,
    attributes: Object.freeze({
      'data-audio-state': typeof entry.audioState === 'string' ? entry.audioState : 'AWAITING_GESTURE',
      'data-visual': typeof entry.visualKind === 'string' ? entry.visualKind : 'SHOCK_RING',
      'data-material': typeof entry.material === 'string' ? entry.material : 'UNKNOWN',
      'data-light': String(entry.light === true),
      'data-destruction-feedback': 'true',
    }),
  });
}

export function createDestructionHud(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createDestructionHud requires an options object');
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.createElement !== 'function') {
    throw new TypeError('createDestructionHud requires a document');
  }
  const parent = options.parent || doc.body;
  if (!parent || typeof parent.appendChild !== 'function') {
    throw new TypeError('createDestructionHud requires a parent element');
  }
  const feedback = options.feedback || null;
  const readFn = typeof options.read === 'function'
    ? options.read
    : (feedback && typeof feedback.hud === 'function'
      ? () => feedback.hud()
      : (feedback && typeof feedback.readModel === 'function'
        ? () => feedback.readModel().hud
        : null));
  if (typeof readFn !== 'function') {
    throw new TypeError('createDestructionHud requires a feedback controller/read function');
  }
  const id = typeof options.id === 'string' && options.id ? options.id : DESTRUCTION_HUD_ID;
  const isActiveGetter = typeof options.isActive === 'function' ? options.isActive : null;
  let activeState = options.active === undefined ? true : Boolean(options.active);
  let disposed = false;
  let lastTick = null;
  let lastSignature = '';
  let lastHidden = true;
  let lastPlan = null;

  const element = createNode(doc, 'div', {
    id,
    className: 'destruction-feedback-hud',
    attrs: {
      role: 'status',
      'aria-live': 'polite',
      'aria-atomic': 'true',
      'aria-label': 'Destruction feedback',
      'data-destruction-hud': 'true',
      'data-audio-state': 'AWAITING_GESTURE',
      'data-visual': 'SHOCK_RING',
      'data-destruction-feedback': 'true',
    },
  });
  element.hidden = true;
  const textNode = createNode(doc, 'span', {
    className: 'destruction-feedback-hud-text',
    text: '',
  });
  element.appendChild(textNode);
  parent.appendChild(element);

  const stats = {
    reads: 0,
    renders: 0,
    writes: 0,
    skippedClosed: 0,
    skippedUnchanged: 0,
    invalidTicks: 0,
    readFailures: 0,
    listeners: 0,
    xpWrites: 0,
    xpLossMessages: 0,
    forbiddenCopyMessages: 0,
    lastTick: null,
  };

  function resolveActive() {
    if (disposed) return false;
    if (isActiveGetter) return Boolean(isActiveGetter());
    return activeState !== false;
  }

  function result(code, extra = {}) {
    return cloneFreeze({
      code,
      reads: 0,
      renders: 0,
      writes: 0,
      tick: null,
      hidden: element.hidden,
      planText: lastPlan ? lastPlan.text : null,
      xpLossMessages: 0,
      forbiddenCopyMessages: 0,
      listeners: 0,
      ...extra,
    });
  }

  function hide(extra = {}) {
    if (!lastHidden) {
      lastHidden = true;
      lastPlan = null;
      lastSignature = '';
      element.hidden = true;
      element.setAttribute('aria-hidden', 'true');
      textNode.textContent = '';
      stats.writes += 1;
      stats.renders += 1;
      return result(DESTRUCTION_HUD_CODES.UPDATED, {
        reads: extra.reads ?? 0,
        renders: 1,
        writes: 1,
        tick: extra.tick ?? null,
        hidden: true,
        planText: null,
        xpLossMessages: stats.xpLossMessages,
        forbiddenCopyMessages: stats.forbiddenCopyMessages,
      });
    }
    return result(DESTRUCTION_HUD_CODES.SKIPPED_UNCHANGED, {
      reads: extra.reads ?? 0,
      tick: extra.tick ?? null,
      hidden: true,
      planText: null,
      xpLossMessages: stats.xpLossMessages,
      forbiddenCopyMessages: stats.forbiddenCopyMessages,
    });
  }

  function update(tickInput) {
    if (disposed) {
      return result(DESTRUCTION_HUD_CODES.DISPOSED, { reason: 'DISPOSED', hidden: true, planText: null });
    }
    const tick = tickInput === undefined ? (lastTick === null ? 0 : lastTick + 1) : tickInput;
    if (!validTick(tick)) {
      stats.invalidTicks += 1;
      return result(DESTRUCTION_HUD_CODES.INVALID_TICK, { tick: validTick(tick) ? tick : null });
    }
    lastTick = tick;
    stats.lastTick = tick;
    if (!resolveActive()) {
      stats.skippedClosed += 1;
      return hide({ tick, reads: 0, closed: true });
    }
    stats.reads += 1;
    let entry;
    try {
      entry = readFn(tick);
    } catch (error) {
      stats.readFailures += 1;
      return result(DESTRUCTION_HUD_CODES.READ_FAILED, {
        reads: 1,
        tick,
        reason: typeof error?.message === 'string' ? error.message : String(error),
      });
    }
    const plan = buildDestructionHudPlan(entry);
    if (!plan) {
      if (lastHidden) {
        stats.skippedUnchanged += 1;
        return result(DESTRUCTION_HUD_CODES.SKIPPED_UNCHANGED, {
          reads: 1,
          tick,
          hidden: true,
          planText: null,
          xpLossMessages: stats.xpLossMessages,
          forbiddenCopyMessages: stats.forbiddenCopyMessages,
        });
      }
      return hide({ tick, reads: 1 });
    }
    if (plan.forbiddenCopy) stats.forbiddenCopyMessages += 1;
    const signature = `${plan.sequence}|${plan.text}|${plan.audioState}|${plan.material}|${plan.archetype}|${plan.light}|${plan.intensity}`;
    if (signature === lastSignature && !lastHidden) {
      stats.skippedUnchanged += 1;
      return result(DESTRUCTION_HUD_CODES.SKIPPED_UNCHANGED, {
        reads: 1,
        tick,
        hidden: false,
        planText: lastPlan ? lastPlan.text : plan.text,
        xpLossMessages: stats.xpLossMessages,
        forbiddenCopyMessages: stats.forbiddenCopyMessages,
      });
    }
    lastSignature = signature;
    lastPlan = plan;
    if (textNode.textContent !== plan.text) textNode.textContent = plan.text;
    for (const [name, value] of Object.entries(plan.attributes)) {
      element.setAttribute(name, value);
    }
    element.setAttribute('aria-hidden', 'false');
    if (lastHidden) {
      lastHidden = false;
      element.hidden = false;
    }
    stats.writes += 1;
    stats.renders += 1;
    return result(DESTRUCTION_HUD_CODES.UPDATED, {
      reads: 1,
      renders: 1,
      writes: 1,
      tick,
      hidden: false,
      planText: plan.text,
      xpLossMessages: stats.xpLossMessages,
      forbiddenCopyMessages: stats.forbiddenCopyMessages,
      audioState: plan.audioState,
      visualKind: plan.visualKind,
    });
  }

  function planText() {
    return lastPlan ? lastPlan.text : null;
  }

  function hideNow() {
    return hide({ tick: lastTick });
  }

  function statsView() {
    return cloneFreeze({ ...stats, hidden: element.hidden, role: element.getAttribute?.('role') ?? null });
  }

  return Object.freeze({
    version: DESTRUCTION_HUD_VERSION,
    id,
    element,
    update,
    hide: hideNow,
    planText,
    stats: statsView,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (element.parentNode && typeof element.parentNode.removeChild === 'function') {
        element.parentNode.removeChild(element);
      }
    },
  });
}
