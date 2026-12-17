/**
 * Deterministic tests for PBI 346: learning/profile UI over real domain read
 * models and write paths — truthful explanations/notifications, profile
 * history/restore/new/style reset, MANUAL_TUNING sliders with confirmation and
 * real refusals, open-only panel refresh and zero global listeners.
 *
 * Uses an in-memory fake DOM and explicit 120 Hz tick integers; no real DOM,
 * browser, wall clock, timers, network or unseeded randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LEARNING_PANEL_ID,
  LEARNING_PANEL_HOTKEY,
  LEARNING_UI_REFRESH_TICKS,
  LEARNING_UI_TICK_HZ,
  NO_NEW_VERSION_TEXT,
  aggregateExplanationFrame,
  buildManualReadModel,
  buildProfileReadModel,
  createLearningNotificationView,
  createLearningPanel,
  createLearningUiService,
  createProfileActivationRouter,
  createProfileBarrierHost,
  formatDelta,
  formatUnitValue,
  projectExplanation,
  projectNotificationRows,
} from '../src/ui/learning-panel.js';
import {
  MANUAL_TUNING_DRAFT_STATES,
  MANUAL_TUNING_REASONS,
  MANUAL_TUNING_STATUSES,
  createManualTuningController,
} from '../src/sim/manual-tuning.js';
import {
  PROFILE_REASONS,
  PROFILE_VALUE_ORIGINS,
  createProfileStore,
  validateProfileDelta,
  verifyProfileVersionChecksum,
} from '../src/sim/profiles.js';
import {
  NOTIFICATION_LABELS,
  NOTIFICATION_STATES,
  createLearningExplanation,
  createLiveLearningLoop,
  createNotificationEvent,
  createNotificationFeed,
  deriveGenerationKey,
  deriveJobKey,
} from '../src/sim/learning.js';
import { V1_PARAMETER_KEYS, getParameter } from '../src/sim/parameters.js';
import {
  PANEL_CLOSE_REASONS,
  PANEL_REFRESH_CODES,
  createPanelHost,
} from '../src/ui/panels.js';
import { assertCanonicalEqual, canonicalJSON } from './helpers/index.mjs';

const ENGINE = 'engine-ui';
const PROFILE_ID = 'profile-ui';
const BASE_VERSION = 'profile-ui-v1';
const SESSION_ID = 'session:ui';
const PLAYER_ID = 'player:ui';
const TICK = 10;

/* -------------------------------------------------------------------------- */
/* Fake DOM (no real browser/DOM)                                             */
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
    this.value = '';
    this.type = '';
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
    if (key === 'class') this.className = text;
    if (key === 'value') this.value = text;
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
    this.focusCalls += 1;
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
      doc.globalListenerAdds += 1;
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

/* -------------------------------------------------------------------------- */
/* Real domain fixture (store, activation router, barrier host, loop, manual) */
/* -------------------------------------------------------------------------- */

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function createMockFleet(initialVersion) {
  const states = new Map([
    ['vehicle:ui:0', { tick: 0, controlMode: 'AUTO', appliedProfileVersion: initialVersion }],
    ['vehicle:ui:1', { tick: 0, controlMode: 'AUTO', appliedProfileVersion: initialVersion }],
  ]);
  const calls = [];
  const registry = {
    list() {
      return [...states.keys()].sort();
    },
    state(vehicleId) {
      const state = states.get(vehicleId);
      return state ? { ...state } : undefined;
    },
    updateState(vehicleId, patch) {
      const current = states.get(vehicleId);
      if (!current) throw new Error('missing vehicle');
      for (const key of Object.keys(patch)) {
        if (key !== 'tick' && key !== 'controlMode' && key !== 'appliedProfileVersion') {
          throw new Error(`unknown patch field ${key}`);
        }
      }
      if (patch.tick !== undefined && patch.tick < current.tick) throw new Error('stale tick');
      calls.push({ vehicleId, patch: { ...patch } });
      const next = { ...current, ...patch };
      states.set(vehicleId, next);
      return { ...next };
    },
  };
  return { registry, states, calls };
}

function createMockHostPorts(profileId, baseVersionId, learningEpoch = 0) {
  let currentSegment = {
    segmentId: 'segment:0',
    profileId,
    learningEpoch,
    baseVersionId,
    state: 'OPEN',
  };
  let sequence = 0;
  const physicalState = { vehicles: { 'vehicle:ui:0': { x: 1, z: 2, speed: 3, heading: 0.5 } } };
  const segmentCalls = { current: 0, close: [], reopen: [], open: [] };
  const jobCalls = [];
  const segments = {
    current() {
      segmentCalls.current += 1;
      return currentSegment ? copy(currentSegment) : null;
    },
    close(context) {
      segmentCalls.close.push(copy(context));
      currentSegment = null;
      return { ok: true, closed: true, segmentId: context.segmentId, reason: context.reason, tick: context.tick };
    },
    reopen(segment) {
      segmentCalls.reopen.push(copy(segment));
      currentSegment = copy(segment);
      return copy(segment);
    },
    open(context) {
      segmentCalls.open.push(copy(context));
      sequence += 1;
      currentSegment = {
        segmentId: `segment:${sequence}`,
        tick: context.tick,
        profileId: context.profileId,
        learningEpoch: context.learningEpoch,
        baseVersionId: context.baseVersionId,
        state: 'OPEN',
      };
      return copy(currentSegment);
    },
  };
  const physical = {
    snapshot() {
      return copy(physicalState);
    },
  };
  const jobs = {
    cancelGeneration(context) {
      jobCalls.push(copy(context));
      return { ok: true, cancelled: 0 };
    },
  };
  return {
    segments,
    physical,
    jobs,
    segmentCalls,
    jobCalls,
    physicalState,
    getCurrentSegment: () => (currentSegment ? copy(currentSegment) : null),
  };
}

function createLearningReads(segment) {
  const key = 'speed_delta_urban';
  const opportunityId = `opp:${segment.segmentId}`;
  return {
    key,
    evidenceEntries: [{
      key,
      opportunity: {
        opportunityId,
        occurrence: 0,
        kind: 'RED',
        sessionId: segment.sessionId,
        worldEpoch: segment.worldEpoch,
        vehicleId: 'vehicle:ui:0',
        incarnation: 0,
        segmentId: segment.segmentId,
        state: 'RESOLVED',
        learningEligible: true,
        outcome: 'HELD',
      },
      window: {
        opportunityId,
        occurrence: 0,
        kind: 'RED',
        sessionId: segment.sessionId,
        worldEpoch: segment.worldEpoch,
        vehicleId: 'vehicle:ui:0',
        incarnation: 0,
        segmentId: segment.segmentId,
        segmentMode: 'LEARNING',
        learningEligible: true,
        label: 'FREE_TRAFFIC',
        class: 'ELIGIBLE',
      },
      prefix: true,
      observedTicks: 1200,
    }],
    factsByKey: {
      [key]: [
        { speedMps: 14, postedLimitMps: 10, roadKind: 'URBAN', observedTicks: 600 },
        { speedMps: 14, postedLimitMps: 10, roadKind: 'URBAN', observedTicks: 600 },
      ],
    },
  };
}

function createDomainFixture() {
  const store = createProfileStore({
    engineVersion: ENGINE,
    validateDelta: validateProfileDelta,
  });
  const baseCreated = store.createBase({
    profileId: PROFILE_ID,
    versionId: BASE_VERSION,
    reason: 'BASE',
  });
  assert.equal(baseCreated.ok, true);
  const fleet = createMockFleet(BASE_VERSION);
  const activation = createProfileActivationRouter({
    engineVersion: ENGINE,
    registry: fleet.registry,
    initialProfileId: PROFILE_ID,
    initialVersionId: BASE_VERSION,
    initialTick: 0,
  });
  const hostPorts = createMockHostPorts(PROFILE_ID, BASE_VERSION, 0);
  const barrier = createProfileBarrierHost({
    store,
    activation,
    segments: hostPorts.segments,
    physical: hostPorts.physical,
    jobs: hostPorts.jobs,
    engineVersion: ENGINE,
    profileId: PROFILE_ID,
    baseVersionId: BASE_VERSION,
    activeVersionId: BASE_VERSION,
    learningEpoch: 0,
  });
  const loop = createLiveLearningLoop({
    store,
    activation,
    context: {
      playerId: PLAYER_ID,
      profileId: PROFILE_ID,
      learningEpoch: 0,
      baseVersionId: BASE_VERSION,
      sessionId: SESSION_ID,
      worldEpoch: 0,
    },
    tick: 0,
    activeVersionId: BASE_VERSION,
  });
  const manualTuning = createManualTuningController({
    store,
    barrier,
    engineVersion: ENGINE,
  });
  let currentTick = 0;
  let notifications = null;
  const service = createLearningUiService({
    store,
    barrier,
    activation,
    loop,
    manualTuning,
    getTick: () => currentTick,
    activationBinding: {
      runForProfile(profileIdArg, tickArg, run) {
        return activation.runForProfile(profileIdArg, tickArg, run);
      },
    },
  });
  const fixture = {
    engineVersion: ENGINE,
    profileId: PROFILE_ID,
    baseVersionId: BASE_VERSION,
    store,
    fleet,
    activation,
    hostPorts,
    barrier,
    loop,
    manualTuning,
    service,
    progressSentinel: { xp: 123, level: 4, missions: ['m1'] },
    get tick() { return currentTick; },
    set tick(value) { currentTick = value; },
    get notifications() { return notifications; },
    set notifications(view) { notifications = view; },
    advanceTicks(count = 1) {
      let last = null;
      for (let index = 0; index < count; index += 1) {
        currentTick += 1;
        last = service.tick(currentTick);
        if (notifications !== null) notifications.sync(currentTick);
      }
      return last;
    },
    submitLearningSegment(segmentId = 'segment:learning:1') {
      const context = loop.getContext();
      const segment = {
        segmentId,
        sessionId: context.sessionId,
        worldEpoch: context.worldEpoch,
        playerId: context.playerId,
        profileId: context.profileId,
        learningEpoch: context.learningEpoch,
        baseVersionId: context.baseVersionId,
        mode: 'LEARNING',
        learningEligible: true,
        state: 'CLOSED',
        closeTick: currentTick,
      };
      const submitted = loop.submitClosedSegment(segment, createLearningReads(segment), { tick: currentTick });
      const drained = loop.drain({ tick: currentTick });
      return { segment, submitted, drained, outcome: drained.outcomes[0] ?? null };
    },
  };
  return fixture;
}

function createUiRig() {
  const domain = createDomainFixture();
  const doc = createFakeDocument();
  const hostRef = {};
  const port = createFakePort(doc, hostRef);
  const host = createPanelHost({ document: doc, port });
  hostRef.host = host;
  const notifications = createLearningNotificationView({
    document: doc,
    parent: doc.body,
    learning: domain.loop,
  });
  domain.notifications = notifications;
  const panelWrapper = createLearningPanel({ host, service: domain.service });
  return {
    ...domain,
    doc,
    hostRef,
    port,
    host,
    notifications,
    panelWrapper,
    panel: panelWrapper.panel,
  };
}

/* -------------------------------------------------------------------------- */
/* Explanation / notification input helpers                                   */
/* -------------------------------------------------------------------------- */

function baseExplanationInput(overrides = {}) {
  const profileId = overrides.profileId ?? PROFILE_ID;
  const learningEpoch = overrides.learningEpoch ?? 0;
  const baseVersionId = overrides.baseVersionId ?? BASE_VERSION;
  const segmentId = overrides.segmentId ?? 'segment:1';
  const order = overrides.order ?? 1;
  return {
    sessionId: SESSION_ID,
    worldEpoch: 0,
    tick: TICK,
    segmentId,
    jobKey: deriveJobKey({ segmentId, order }),
    generationKey: deriveGenerationKey({ profileId, learningEpoch, baseVersionId }),
    profileId,
    learningEpoch,
    mode: 'LEARNING',
    order,
    ...overrides,
  };
}

function makeChangedExplanation(overrides = {}) {
  const explanation = createLearningExplanation(baseExplanationInput({
    status: 'CHANGED',
    pipelineStatus: 'COMPOSED',
    versionId: overrides.versionId ?? 'profile-ui:v2',
    changes: overrides.changes ?? [{
      key: 'speed_delta_urban',
      unit: 'm/s',
      previousValue: 0,
      nextValue: 4,
      evidenceCount: 3,
      contexts: ['FREE_TRAFFIC_URBAN'],
      quality: 1,
      uncertainty: 'LOW',
      confidence: 'OBSERVED',
      confidenceLevel: 'HIGH',
      sourceSegments: ['segment:1'],
      reason: 'OBSERVED_SPEED_DELTA',
    }],
    ...overrides,
  }));
  assert.equal(explanation.ok, true, `createLearningExplanation failed: ${explanation.reason}`);
  return explanation;
}

function makeNoChangeExplanation(overrides = {}) {
  const explanation = createLearningExplanation(baseExplanationInput({
    status: 'NO_CHANGE',
    pipelineStatus: 'NO_CHANGE',
    noChangeReason: 'BELOW_THRESHOLD',
    missingContexts: ['speed_delta_urban:WEAK'],
    ...overrides,
  }));
  assert.equal(explanation.ok, true, `createLearningExplanation failed: ${explanation.reason}`);
  return explanation;
}

function makeRejectedExplanation(overrides = {}) {
  const explanation = createLearningExplanation(baseExplanationInput({
    status: 'REJECTED',
    pipelineStatus: 'FAILED',
    reason: 'COMPOSITION_REJECTED',
    detail: 'Candidate out of range',
    ...overrides,
  }));
  assert.equal(explanation.ok, true, `createLearningExplanation failed: ${explanation.reason}`);
  return explanation;
}

function baseNotificationInput(overrides = {}) {
  const profileId = overrides.profileId ?? PROFILE_ID;
  const learningEpoch = overrides.learningEpoch ?? 0;
  const baseVersionId = overrides.baseVersionId ?? BASE_VERSION;
  const segmentId = overrides.segmentId ?? 'segment:1';
  const order = overrides.order ?? 1;
  const state = overrides.state ?? NOTIFICATION_STATES.RESULT;
  return {
    eventId: overrides.eventId ?? `evt:${segmentId}:${order}:${state}`,
    state,
    sessionId: SESSION_ID,
    worldEpoch: 0,
    segmentId,
    jobKey: deriveJobKey({ segmentId, order }),
    generationKey: deriveGenerationKey({ profileId, learningEpoch, baseVersionId }),
    profileId,
    learningEpoch,
    tick: overrides.tick ?? TICK,
    mode: 'LEARNING',
    key: 'speed_delta_urban',
    order,
    ...overrides,
  };
}

function makeNotificationEvent(input) {
  const created = createNotificationEvent(input);
  assert.equal(created.ok, true, `createNotificationEvent failed: ${created.reason}`);
  return created.event;
}

/* -------------------------------------------------------------------------- */
/* Pure projections and formatting                                            */
/* -------------------------------------------------------------------------- */

test('learning UI constants and display formatting match the contract', () => {
  assert.equal(LEARNING_PANEL_ID, 'learning');
  assert.equal(LEARNING_PANEL_HOTKEY, 'F2');
  assert.equal(LEARNING_UI_TICK_HZ, 120);
  assert.equal(LEARNING_UI_REFRESH_TICKS, 12);
  assert.equal(NO_NEW_VERSION_TEXT, 'No new version — evidence does not justify a change');
  assert.equal(formatUnitValue(-0.3, 's'), '-0.3 s');
  assert.equal(formatUnitValue(4, 'm/s'), '4 m/s');
  assert.equal(formatUnitValue(null, 'm/s'), 'null');
  assert.equal(formatDelta(-0.3, 's'), '-0.3 s');
  assert.equal(formatDelta(0.5, 'm/s'), '+0.5 m/s');
  assert.equal(formatDelta(0, 's'), '0 s');
  assert.equal(formatDelta(-0.25, 'probability'), '-0.25');
});

test('explanation projection uses consumed keys/values and never fabricates versions or publication', () => {
  const changed = makeChangedExplanation();
  const changedRow = projectExplanation(changed);
  assert.equal(changedRow.ok, true);
  assert.equal(changedRow.status, 'CHANGED');
  assert.equal(changedRow.versionId, changed.versionId);
  assert.equal(changedRow.published, false);
  assert.equal(changedRow.changes.length, 1);
  const change = changedRow.changes[0];
  assert.equal(change.key, 'speed_delta_urban');
  assert.equal(change.previousValue, 0);
  assert.equal(change.nextValue, 4);
  assert.equal(change.delta, 4);
  assert.equal(change.unit, 'm/s');
  assert.equal(change.previousText, '0 m/s');
  assert.equal(change.nextText, '4 m/s');
  assert.equal(change.deltaText, '+4 m/s');
  assert.equal(change.evidenceCount, 3);
  assert.deepEqual([...change.contexts], ['FREE_TRAFFIC_URBAN']);
  assert.deepEqual([...change.sourceSegments], ['segment:1']);
  assert.match(changedRow.summaryText, /speed_delta_urban/);
  assert.match(changedRow.summaryText, /0 m\/s → 4 m\/s/);
  assert.equal(changedRow.noNewVersionText, null);

  const noChange = makeNoChangeExplanation();
  const noChangeRow = projectExplanation(noChange);
  assert.equal(noChangeRow.status, 'NO_CHANGE');
  assert.equal(noChangeRow.versionId, null);
  assert.equal(noChangeRow.published, false);
  assert.equal(noChangeRow.changes.length, 0);
  assert.ok(noChangeRow.noNewVersionText.startsWith(NO_NEW_VERSION_TEXT));
  assert.match(noChangeRow.noNewVersionText, /BELOW_THRESHOLD/);
  assert.match(noChangeRow.noNewVersionText, /speed_delta_urban:WEAK/);

  const rejected = makeRejectedExplanation();
  const rejectedRow = projectExplanation(rejected);
  assert.equal(rejectedRow.status, 'REJECTED');
  assert.equal(rejectedRow.versionId, null);
  assert.equal(rejectedRow.reason, 'COMPOSITION_REJECTED');
  assert.equal(rejectedRow.detail, 'Candidate out of range');
  assert.match(rejectedRow.noNewVersionText, /No new version/);
  assert.match(rejectedRow.noNewVersionText, /COMPOSITION_REJECTED/);
  assert.match(rejectedRow.noNewVersionText, /Candidate out of range/);

  const malformed = projectExplanation({ status: 'CHANGED', changes: [] });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.rejected, true);
  assert.equal(malformed.code, 'INVALID_EXPLANATION');

  // A foreign/late snapshot becomes ERROR/STALE_JOB with no version or changes.
  const foreign = projectExplanation(changed, {
    currentContext: { profileId: PROFILE_ID, learningEpoch: 1, baseVersionId: 'profile-ui:v3', sessionId: SESSION_ID, worldEpoch: 0 },
  });
  assert.equal(foreign.ok, true);
  assert.equal(foreign.status, 'ERROR');
  assert.equal(foreign.reason, 'STALE_JOB');
  assert.equal(foreign.stale, true);
  assert.equal(foreign.versionId, null);
  assert.equal(foreign.changes.length, 0);
  assert.equal(foreign.published, false);
  assert.equal(foreign.originalStatus, 'CHANGED');
});

test('explanation frame aggregates a generation deterministically, fails whole frames and ignores stale jobs', () => {
  const first = makeChangedExplanation({
    order: 1,
    segmentId: 'segment:a',
    versionId: 'profile-ui:v2',
    changes: [{
      key: 'speed_delta_urban',
      unit: 'm/s',
      previousValue: 0,
      nextValue: 2,
      evidenceCount: 3,
      contexts: ['FREE_TRAFFIC_URBAN'],
      quality: 0.9,
      uncertainty: 'LOW',
      confidence: 'OBSERVED',
      confidenceLevel: 'HIGH',
      sourceSegments: ['segment:a'],
      reason: 'OBSERVED_SPEED_DELTA',
    }],
  });
  const second = makeChangedExplanation({
    order: 2,
    segmentId: 'segment:b',
    tick: TICK + 1,
    versionId: 'profile-ui:v3',
    changes: [
      {
        key: 'following_min_gap',
        unit: 'm',
        previousValue: 1,
        nextValue: 1.5,
        evidenceCount: 3,
        contexts: ['FOLLOWING_LEADER'],
        quality: 0.9,
        uncertainty: 'LOW',
        confidence: 'OBSERVED',
        confidenceLevel: 'HIGH',
        sourceSegments: ['segment:b'],
        reason: 'OBSERVED_FOLLOWING_GAP',
      },
      {
        key: 'speed_delta_urban',
        unit: 'm/s',
        previousValue: 2,
        nextValue: 3,
        evidenceCount: 4,
        contexts: ['FREE_TRAFFIC_URBAN'],
        quality: 0.95,
        uncertainty: 'LOW',
        confidence: 'OBSERVED',
        confidenceLevel: 'HIGH',
        sourceSegments: ['segment:b'],
        reason: 'OBSERVED_SPEED_DELTA',
      },
    ],
  });
  const context = { profileId: PROFILE_ID, learningEpoch: 0, baseVersionId: BASE_VERSION, sessionId: SESSION_ID, worldEpoch: 0 };
  const frame = aggregateExplanationFrame([first, second], { currentContext: context });
  assert.equal(frame.ok, true);
  assert.equal(frame.status, 'CHANGED');
  assert.equal(frame.versionId, 'profile-ui:v3');
  assert.equal(frame.headOrder, 2);
  assert.deepEqual(frame.changes.map((change) => change.key), ['following_min_gap', 'speed_delta_urban']);
  const speed = frame.changes.find((change) => change.key === 'speed_delta_urban');
  assert.equal(speed.previousValue, 2);
  assert.equal(speed.nextValue, 3);
  assert.equal(frame.timeline.length, 2);
  assert.equal(frame.timeline[0].order, 2, 'timeline is newest-first');
  assert.equal(frame.rejectedCount, 0);

  // One failed job fails the whole frame without partial success.
  const rejected = makeRejectedExplanation({ order: 2, segmentId: 'segment:fail' });
  const failedFrame = aggregateExplanationFrame([first, rejected], { currentContext: context });
  assert.equal(failedFrame.status, 'ERROR');
  assert.equal(failedFrame.failed, true);
  assert.equal(failedFrame.versionId, null);
  assert.equal(failedFrame.changes.length, 0);
  assert.equal(failedFrame.reason, 'COMPOSITION_REJECTED');
  assert.match(failedFrame.summaryText, /No new version/);

  // Foreign epoch/generation is stale and never replaces the current result.
  const foreign = makeChangedExplanation({
    order: 3,
    segmentId: 'segment:foreign',
    learningEpoch: 1,
    versionId: 'profile-ui:v9',
  });
  const mixedFrame = aggregateExplanationFrame([first, foreign], { currentContext: context });
  assert.equal(mixedFrame.status, 'CHANGED');
  assert.equal(mixedFrame.versionId, 'profile-ui:v2');
  assert.equal(mixedFrame.changes.length, 1);
  assert.equal(mixedFrame.staleCount, 1);
  const staleRow = mixedFrame.timeline.find((row) => row.stale === true);
  assert.equal(staleRow.status, 'ERROR');
  assert.equal(staleRow.reason, 'STALE_JOB');
  assert.equal(staleRow.versionId, null);

  const malformedFrame = aggregateExplanationFrame([first, { status: 'NOPE' }], { currentContext: context });
  assert.equal(malformedFrame.rejectedCount, 1);
  assert.equal(malformedFrame.status, 'CHANGED');

  const emptyFrame = aggregateExplanationFrame([], { currentContext: context });
  assert.equal(emptyFrame.status, 'EMPTY');
  assert.equal(emptyFrame.hasExplanations, false);
  assert.equal(emptyFrame.versionId, null);
});

test('notification projection keeps RESULT unpublished, PUBLISHED real-payload-only and stale rows discrete', () => {
  const resultEvent = makeNotificationEvent(baseNotificationInput({
    state: NOTIFICATION_STATES.RESULT,
    candidateVersionId: 'profile-ui:v2',
  }));
  const publishedEvent = makeNotificationEvent(baseNotificationInput({
    state: NOTIFICATION_STATES.PUBLISHED,
    published: true,
    versionId: 'profile-ui:v2',
    candidateVersionId: 'profile-ui:v2',
    publication: {
      published: true,
      versionId: 'profile-ui:v2',
      applied: true,
      appliedAtTick: 12,
      commandId: 'act:1',
    },
  }));
  const context = { profileId: PROFILE_ID, learningEpoch: 0, baseVersionId: BASE_VERSION, sessionId: SESSION_ID, worldEpoch: 0 };
  const projected = projectNotificationRows([resultEvent, publishedEvent], { currentContext: context });
  assert.equal(projected.ok, true);
  assert.equal(projected.rows.length, 2);
  const resultRow = projected.rows[0];
  assert.equal(resultRow.state, 'RESULT');
  assert.equal(resultRow.text, 'candidate validat, nu publicat');
  assert.equal(resultRow.published, false);
  assert.equal(resultRow.versionId, null);
  assert.equal(resultRow.dataAttributes['data-published'], 'false');
  assert.equal(resultRow.displayText.includes('profil publicat'), false);
  const publishedRow = projected.rows[1];
  assert.equal(publishedRow.state, 'PUBLISHED');
  assert.equal(publishedRow.published, true);
  assert.equal(publishedRow.versionId, 'profile-ui:v2');
  assert.equal(publishedRow.dataAttributes['data-published'], 'true');
  assert.equal(publishedRow.publication.versionId, 'profile-ui:v2');
  assert.match(publishedRow.displayText, /profil publicat/);

  // Forged non-publication PUBLISHED input is rejected, never upgraded.
  const forged = { ...publishedEvent, published: false, publication: null };
  const refused = projectNotificationRows([forged]);
  assert.equal(refused.rows.length, 0);
  assert.equal(refused.rejected, 1);

  // Missing evidence keeps a real zero episode count.
  const insufficient = makeNotificationEvent(baseNotificationInput({
    state: NOTIFICATION_STATES.INSUFFICIENT_EVIDENCE,
    segmentId: 'segment:2',
    missingItems: [{
      key: 'speed_delta_urban',
      label: 'Urban speed delta',
      state: 'UNOBSERVED',
      episodeCount: 0,
    }],
  }));
  const insufficientRow = projectNotificationRows([insufficient]).rows[0];
  assert.equal(insufficientRow.missingItems[0].episodeCount, 0);
  assert.match(insufficientRow.missingItems[0].text, /0 episodes/);
  assert.equal(insufficientRow.published, false);

  // Stale/foreign events become STALE with a derived event id and never keep publication.
  const staleEvent = makeNotificationEvent(baseNotificationInput({
    state: NOTIFICATION_STATES.RESULT,
    eventId: 'evt:stale',
    learningEpoch: 0,
  }));
  const staleProject = projectNotificationRows([staleEvent], {
    currentContext: { profileId: PROFILE_ID, learningEpoch: 1, baseVersionId: 'profile-ui:v3', sessionId: SESSION_ID, worldEpoch: 0 },
  });
  assert.equal(staleProject.rows.length, 1);
  assert.equal(staleProject.rows[0].state, 'STALE');
  assert.equal(staleProject.rows[0].eventId, 'stale:evt:stale');
  assert.equal(staleProject.rows[0].published, false);
  assert.equal(staleProject.rows[0].versionId, null);
  assert.equal(staleProject.rows[0].displayText.includes('profil publicat'), false);
  assert.equal(staleProject.stale, 1);
});

/* -------------------------------------------------------------------------- */
/* Notification view DOM behavior                                             */
/* -------------------------------------------------------------------------- */

test('notification view renders real events with bounded writes, stable rows, stale classification and zero listeners', () => {
  const doc = createFakeDocument();
  let events = [];
  const source = { list: () => events };
  const view = createLearningNotificationView({ document: doc, parent: doc.body, source });
  assert.equal(view.id, 'learning-notifications');
  assert.equal(view.section.getAttribute('role'), 'status');
  assert.equal(view.section.getAttribute('aria-live'), 'polite');
  assert.equal(view.section.hidden, true);
  assert.equal(view.stats().keyListeners, 0);
  assert.equal(view.stats().globalListeners, 0);
  assert.equal(doc.globalListenerAdds, 0);

  const empty = view.sync(0);
  assert.equal(empty.code, 'SKIPPED_UNCHANGED');
  assert.equal(empty.writes, 0);
  assert.equal(view.stats().writes, 0);

  const resultEvent = makeNotificationEvent(baseNotificationInput({
    state: NOTIFICATION_STATES.RESULT,
    segmentId: 'segment:a',
    order: 1,
    eventId: 'evt:a:1',
    candidateVersionId: 'profile-ui:v2',
  }));
  events = [resultEvent];
  const first = view.sync(0);
  assert.equal(first.code, 'UPDATED');
  assert.equal(first.writes, 1);
  assert.equal(view.section.hidden, false);
  assert.equal(view.rows().length, 1);
  assert.equal(view.rows()[0].text, NOTIFICATION_LABELS.RESULT);
  assert.equal(view.rows()[0].published, false);
  const rowNode = view.section.children[0];
  assert.equal(rowNode.getAttribute('data-state'), 'RESULT');
  assert.equal(rowNode.getAttribute('data-published'), 'false');
  assert.equal(rowNode.getAttribute('data-event-id'), 'evt:a:1');
  assert.equal(doc.globalListenerAdds, 0);

  const same = view.sync(0);
  assert.equal(same.code, 'SKIPPED_UNCHANGED');
  assert.equal(same.writes, 0);
  assert.equal(view.section.children[0], rowNode, 'unchanged rows keep the same DOM node');

  // A same-kind change in the same segment is throttled until 12 fixed ticks.
  const secondSameKind = makeNotificationEvent(baseNotificationInput({
    state: NOTIFICATION_STATES.RESULT,
    segmentId: 'segment:a',
    order: 2,
    eventId: 'evt:a:2',
    tick: 1,
  }));
  events = [resultEvent, secondSameKind];
  const throttled = view.sync(1);
  assert.equal(throttled.code, 'SKIPPED_THROTTLED');
  assert.equal(throttled.writes, 0);
  assert.equal(view.rows().length, 1);
  const due = view.sync(12);
  assert.equal(due.code, 'UPDATED');
  assert.equal(due.writes, 1);
  assert.equal(view.rows().length, 2);
  assert.equal(view.section.children[0], rowNode, 'existing row node is preserved across updates');

  // A new kind bypasses the cadence, and duplicate event ids never add rows.
  const publishedEvent = makeNotificationEvent(baseNotificationInput({
    state: NOTIFICATION_STATES.PUBLISHED,
    segmentId: 'segment:a',
    order: 2,
    eventId: 'evt:a:2:pub',
    tick: 12,
    published: true,
    versionId: 'profile-ui:v2',
    candidateVersionId: 'profile-ui:v2',
    publication: { published: true, versionId: 'profile-ui:v2', applied: true, appliedAtTick: 12 },
  }));
  events = [resultEvent, secondSameKind, publishedEvent];
  const bypass = view.sync(13);
  assert.equal(bypass.code, 'UPDATED');
  assert.equal(bypass.writes, 1);
  assert.equal(view.rows().length, 3);
  assert.equal(view.rows()[2].published, true);
  assert.equal(view.rows()[2].dataAttributes['data-published'], 'true');
  assert.equal(view.section.children[2].getAttribute('data-published'), 'true');
  const duplicate = view.sync(13);
  assert.equal(duplicate.code, 'SKIPPED_UNCHANGED');
  assert.equal(duplicate.writes, 0);

  // Max three visible rows; invalid events are rejected and never invent a row.
  const third = makeNotificationEvent(baseNotificationInput({
    state: NOTIFICATION_STATES.NO_CHANGE,
    segmentId: 'segment:c',
    order: 1,
    eventId: 'evt:c:1',
    tick: 14,
  }));
  events = [resultEvent, secondSameKind, publishedEvent, third, { state: 'BROKEN' }];
  const capped = view.sync(24);
  assert.equal(capped.code, 'UPDATED');
  assert.equal(capped.rejected, 1);
  assert.equal(view.rows().length, 3);
  assert.equal(view.rows()[0].eventId, 'evt:a:2');
  assert.equal(view.rows()[2].eventId, 'evt:c:1');

  // Stale context reclassifies valid events and clears published flags.
  view.dispose();
  assert.equal(doc.getElementById('learning-notifications'), null);
  assert.equal(doc.globalListenerAdds, 0);

  const doc2 = createFakeDocument();
  const view2 = createLearningNotificationView({
    document: doc2,
    parent: doc2.body,
    source: { list: () => [publishedEvent] },
    getCurrentContext: () => ({
      profileId: PROFILE_ID,
      learningEpoch: 1,
      baseVersionId: 'profile-ui:v9',
      sessionId: SESSION_ID,
      worldEpoch: 0,
    }),
  });
  const stale = view2.sync(0);
  assert.equal(stale.code, 'UPDATED');
  assert.equal(view2.rows().length, 1);
  assert.equal(view2.rows()[0].state, 'STALE');
  assert.equal(view2.rows()[0].published, false);
  assert.equal(view2.rows()[0].dataAttributes['data-published'], 'false');
  assert.equal(view2.section.children[0].getAttribute('data-published'), 'false');
  view2.dispose();
});

/* -------------------------------------------------------------------------- */
/* Profile/manual read models, activation router and barrier host              */
/* -------------------------------------------------------------------------- */

test('profile and manual read models expose real store state, reserved keys and immutable drafts', () => {
  const fixture = createDomainFixture();
  const profile = buildProfileReadModel({
    store: fixture.store,
    barrier: fixture.barrier,
    activation: fixture.activation,
    tick: 0,
  });
  assert.equal(profile.ok, true);
  assert.equal(profile.profileId, PROFILE_ID);
  assert.equal(profile.activeVersionId, BASE_VERSION);
  assert.equal(profile.baseVersionId, BASE_VERSION);
  assert.equal(profile.missingVersion, null);
  assert.equal(profile.activeVersion.origin, PROFILE_VALUE_ORIGINS.BASE);
  assert.equal(profile.checksum.ok, true);
  assert.equal(profile.history.complete, true);
  assert.equal(profile.history.rows.length, 1);
  assert.equal(profile.history.rows[0].isActive, true);
  assert.equal(profile.history.rows[0].checksumOk, true);
  assert.equal(profile.keyRows.length, 80);
  for (const row of profile.keyRows) {
    assert.equal(typeof row.text, 'string');
  }
  const urban = profile.keyRows.find((row) => row.key === 'speed_delta_urban');
  assert.equal(urban.stage, 'M');
  assert.equal(urban.origin, PROFILE_VALUE_ORIGINS.BASE);
  assert.equal(urban.evidenceStatus, 'UNOBSERVED');
  assert.equal(urban.evidenceSource, 'NO_EVIDENCE_RECORD');
  assert.equal(urban.reason, 'BASE');
  assert.equal(urban.valueText, '0 m/s');
  const reserved = profile.keyRows.find((row) => row.key === 'yellow_stop_probability');
  assert.equal(reserved.reserved, true);
  assert.equal(reserved.value, null);
  assert.equal(reserved.valueText, 'null');
  assert.equal(reserved.origin, null);
  assert.equal(reserved.supportStatus, 'RESERVED');
  assert.equal(reserved.evidenceStatus, 'RESERVED');
  assert.match(reserved.text, /RESERVED/);
  assert.match(reserved.text, /null/);

  // Missing active version is an explicit empty, not a fabricated profile.
  const missing = buildProfileReadModel({
    store: fixture.store,
    barrier: {
      getState: () => ({ profileId: PROFILE_ID, baseVersionId: null, activeVersionId: 'missing-version', learningEpoch: 0 }),
      getPendingBarrier: () => null,
    },
    activation: fixture.activation,
    tick: 0,
  });
  assert.equal(missing.missingVersion, 'MISSING_VERSION');
  assert.equal(missing.activeVersion, null);
  assert.equal(missing.checksum.ok, false);
  assert.equal(missing.keyRows.find((row) => row.key === 'speed_delta_urban').valueText, 'null');
  assert.equal(missing.keyRows.find((row) => row.key === 'speed_delta_urban').evidenceStatus, 'MISSING_VERSION');

  const manualEmpty = buildManualReadModel({
    store: fixture.store,
    barrier: fixture.barrier,
    manualTuning: fixture.manualTuning,
    tick: 0,
  });
  assert.equal(manualEmpty.sliders.length, V1_PARAMETER_KEYS.length);
  assert.equal(manualEmpty.draft, null);
  assert.equal(manualEmpty.draftStale, false);
  const gapSlider = manualEmpty.sliders.find((row) => row.key === 'following_min_gap');
  assert.equal(gapSlider.unit, 'm');
  assert.equal(gapSlider.min, 0.2);
  assert.equal(gapSlider.max, 15);
  assert.equal(gapSlider.baseValue, getParameter('following_min_gap').default);
  assert.equal(gapSlider.stagedValue, getParameter('following_min_gap').default);
  assert.equal(gapSlider.changed, false);
  for (const slider of manualEmpty.sliders) {
    assert.ok(slider.min < slider.max);
    assert.ok(slider.step > 0);
    assert.equal(slider[`sliderId`], `learning-slider-${slider.key}`);
  }

  const staged = fixture.service.stageManualValue({ key: 'speed_delta_urban', value: 2.5 });
  assert.equal(staged.ok, true);
  assert.equal(staged.status, 'DRAFT');
  const draft = fixture.service.getActiveDraft();
  assert.equal(draft.baseVersionId, BASE_VERSION);
  assert.equal(draft.values.speed_delta_urban, 2.5);
  const manualDraft = buildManualReadModel({
    store: fixture.store,
    barrier: fixture.barrier,
    manualTuning: fixture.manualTuning,
    draft,
    tick: 0,
  });
  assert.equal(manualDraft.draft.revision, 1);
  assert.equal(manualDraft.draft.differences.length, 1);
  assert.equal(manualDraft.draft.differences[0].key, 'speed_delta_urban');
  assert.equal(manualDraft.draft.differences[0].oldText, '0 m/s');
  assert.equal(manualDraft.draft.differences[0].newText, '2.5 m/s');
  assert.equal(manualDraft.draft.differences[0].evidence, null);
  assert.equal(manualDraft.draftStale, false);
  assert.equal(manualDraft.sliders.find((row) => row.key === 'speed_delta_urban').stagedValue, 2.5);

  const staleProjection = buildManualReadModel({
    store: fixture.store,
    barrier: {
      getState: () => ({ profileId: PROFILE_ID, baseVersionId: 'profile-ui:v2', activeVersionId: 'profile-ui:v2', learningEpoch: 1 }),
      getPendingBarrier: () => null,
    },
    manualTuning: fixture.manualTuning,
    draft,
    tick: 0,
  });
  assert.equal(staleProjection.draftStale, true);
  assert.equal(staleProjection.draft.staleReason, 'STALE_BASE');
});

test('activation router re-pins new profiles with rollback and barrier host adopts applied learning versions', () => {
  const fixture = createDomainFixture();
  // Initial pinned profile publishes a version in the same profile.
  const baseRestore = fixture.barrier.restore({ tick: TICK, versionId: BASE_VERSION });
  assert.equal(baseRestore.status, 'ALREADY_ACTIVE');

  // A rejected cross-profile run restores the previous binding.
  const rejected = fixture.activation.runForProfile('profile-other', TICK, () => ({
    ok: false,
    status: 'REJECTED',
    code: 'ACTIVATION_REJECTED',
  }));
  assert.equal(rejected.ok, false);
  assert.equal(fixture.activation.profileId, PROFILE_ID);

  // A committed cross-profile run keeps the new controller and disposes the old.
  const committed = fixture.activation.runForProfile('profile-next', TICK, () => {
    const publish = fixture.activation.publish({
      profileId: 'profile-next',
      versionId: 'profile-next:v1',
      engineVersion: ENGINE,
      origin: 'MANUAL_TUNING',
      publishedAtTick: TICK,
      activateAtTick: TICK + 1,
      currentTick: TICK,
    });
    assert.equal(publish.ok, true);
    return { ok: true, status: 'COMMITTED', committed: true, initial: false };
  });
  assert.equal(committed.status, 'COMMITTED');
  assert.equal(fixture.activation.profileId, 'profile-next');

  // Adopting an applied learning version advances the barrier base without a
  // new version or learning epoch and preserves checksums/history.
  const fresh = createDomainFixture();
  const beforeVersions = fresh.store.listVersions(PROFILE_ID).length;
  const learned = fresh.submitLearningSegment('segment:adopt');
  assert.equal(learned.outcome.status, 'COMPOSED');
  const learnedVersionId = learned.outcome.versionId;
  const firstTick = fresh.advanceTicks(1);
  assert.equal(firstTick.adoption.adopted, true);
  assert.equal(firstTick.adoption.status, 'ADOPTED');
  assert.equal(firstTick.adoption.previousBaseVersionId, BASE_VERSION);
  assert.equal(fresh.barrier.getState().baseVersionId, learnedVersionId);
  assert.equal(fresh.barrier.getState().activeVersionId, learnedVersionId);
  assert.equal(fresh.barrier.getState().learningEpoch, 0);
  assert.equal(fresh.store.listVersions(PROFILE_ID).length, beforeVersions + 1);
  assert.equal(verifyProfileVersionChecksum(fresh.store.getVersion(learnedVersionId)).ok, true);
  // Re-adoption is an explicit no-op.
  const again = fresh.barrier.adoptActiveVersion({ profileId: PROFILE_ID, versionId: learnedVersionId, tick: fresh.tick + 1 });
  assert.equal(again.ok, true);
  assert.equal(again.status, 'ALREADY_ACTIVE');
  assert.equal(again.adopted, false);
  const mismatch = fresh.barrier.adoptActiveVersion({ profileId: 'profile-other', versionId: learnedVersionId, tick: fresh.tick + 1 });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, PROFILE_REASONS.PROFILE_MISMATCH);
  assert.equal(fresh.barrier.adoptActiveVersion({ profileId: PROFILE_ID, versionId: 'missing', tick: fresh.tick + 1 }).code, 'VERSION_NOT_FOUND');
});

/* -------------------------------------------------------------------------- */
/* Panel accessibility, closed zero reads and real explanations/notifications */
/* -------------------------------------------------------------------------- */

test('panel respects the accessibility contract, closed zero reads and zero global listeners', () => {
  const rig = createUiRig();
  const { panel, panelWrapper, host, doc, port } = rig;
  assert.equal(panelWrapper.id, 'learning');
  assert.equal(panel.id, 'learning');
  assert.equal(panel.isOpen, false);
  assert.equal(panel.dialog.hidden, true);
  assert.equal(doc.globalListenerAdds, 0);
  assert.equal(panel.stats().reads, 0);
  assert.equal(panel.stats().renders, 0);
  assert.equal(rig.service.stats().counters.reads, 0);
  assert.equal(doc.getElementById('learning-notifications').getAttribute('role'), 'status');

  const closed = panel.refresh(0);
  assert.equal(closed.code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(closed.reads, 0);
  assert.equal(closed.renders, 0);
  assert.equal(panel.stats().reads, 0);
  assert.equal(rig.service.stats().counters.reads, 0);
  assert.equal(panelWrapper.stats().writes, 0);
  assert.equal(panelWrapper.stats().keyListeners, 0);
  assert.equal(host.handleKey('Escape'), false);

  const opened = host.open('learning', { tick: 0 });
  assert.equal(opened.ok, true);
  assert.equal(opened.code, 'OPENED');
  assert.equal(opened.refresh.code, PANEL_REFRESH_CODES.REFRESHED);
  assert.equal(panel.isOpen, true);
  assert.equal(port.paused, true);
  assert.equal(rig.service.stats().counters.reads, 1);
  assert.equal(panel.stats().reads, 1);
  assert.equal(panel.stats().renders, 1);
  const dialog = panel.dialog;
  assert.equal(dialog.getAttribute('role'), 'dialog');
  assert.equal(dialog.getAttribute('aria-modal'), 'true');
  const title = doc.getElementById(dialog.getAttribute('aria-labelledby'));
  const description = doc.getElementById(dialog.getAttribute('aria-describedby'));
  assert.equal(title.textContent, 'Learning & profile');
  assert.match(description.textContent, /Real learning explanations/);
  assert.equal(isAncestor(dialog, doc.activeElement), true, 'focus must enter the dialog');
  assert.equal(doc.activeElement, panel.closeButton);
  const buttons = collectElements(dialog, 'button');
  assert.ok(buttons.length >= 6);
  for (const button of buttons) assert.equal(button.getAttribute('type'), 'button');
  assert.equal(doc.getElementById('learning-profile-id').textContent, PROFILE_ID);
  assert.equal(doc.getElementById('learning-active-version').textContent, BASE_VERSION);
  assert.equal(doc.getElementById('learning-base-version').textContent, BASE_VERSION);
  assert.equal(doc.getElementById('learning-learning-epoch').textContent, '0');
  assert.match(doc.getElementById('learning-checksum').textContent, /verified/);
  assert.equal(doc.getElementById('learning-key-rows').children.length, 80);
  assert.match(doc.getElementById('learning-key-yellow_stop_probability').textContent, /RESERVED/);
  assert.match(doc.getElementById('learning-key-yellow_stop_probability').textContent, /null/);
  assert.match(doc.getElementById('learning-key-speed_delta_urban').textContent, /BASE/);
  assert.match(doc.getElementById('learning-key-speed_delta_urban').textContent, /UNOBSERVED/);
  const sliders = collectElements(doc.getElementById('learning-sliders'), 'input');
  assert.equal(sliders.length, 24);
  const urbanSlider = doc.getElementById('learning-slider-speed_delta_urban');
  assert.equal(urbanSlider.getAttribute('type'), 'range');
  assert.equal(urbanSlider.getAttribute('min'), '-8');
  assert.equal(urbanSlider.getAttribute('max'), '15');
  assert.equal(urbanSlider.value, '0');
  assert.match(urbanSlider.getAttribute('aria-label'), /speed_delta_urban/);
  assert.equal(doc.getElementById('learning-history').children.length, 1);
  assert.equal(doc.getElementById('learning-history').children[0].getAttribute('data-active'), 'true');
  assert.match(collectText(doc.getElementById('learning-explanations')), /No learning explanations yet/);
  const panelText = collectText(dialog);
  assert.match(panelText, /XP, missions and progression are untouched/);
  assert.equal(/\bpenalt|pierdere|penaliz|XP loss/i.test(panelText), false, 'panel must not promise XP loss or penalties');

  for (let index = 0; index < 5; index += 1) {
    host.handleKey('Tab');
    assert.equal(isAncestor(dialog, doc.activeElement), true, 'Tab must stay trapped');
  }
  for (let index = 0; index < 5; index += 1) {
    host.handleKey('Tab', { shiftKey: true });
    assert.equal(isAncestor(dialog, doc.activeElement), true, 'Shift+Tab must stay trapped');
  }

  const closedOutcome = host.handleKey('Escape');
  assert.equal(closedOutcome, true);
  assert.equal(panel.isOpen, false);
  assert.equal(panel.lastCloseReason, PANEL_CLOSE_REASONS.ESCAPE);
  assert.equal(port.paused, false);
  assert.equal(panel.dialog.hidden, true);
  const readsAfterClose = rig.service.stats().counters.reads;
  const afterClose = panel.refresh(24);
  assert.equal(afterClose.code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(afterClose.reads, 0);
  assert.equal(afterClose.renders, 0);
  assert.equal(rig.service.stats().counters.reads, readsAfterClose);
  assert.equal(doc.globalListenerAdds, 0);

  // Reopening while paused restores the exact paused state and still adds no listeners.
  port.paused = true;
  const reopened = host.open('learning', { tick: 24 });
  assert.equal(reopened.ok, true);
  host.handleKey('Escape');
  assert.equal(panel.isOpen, false);
  assert.equal(port.paused, true);
  assert.equal(doc.globalListenerAdds, 0);
  panelWrapper.dispose();
  assert.equal(doc.globalListenerAdds, 0);
});

test('real learning explanations and notifications stay truthful until real activation applies', () => {
  const rig = createUiRig();
  const { panel, host, doc, loop, store, notifications } = rig;
  const learned = rig.submitLearningSegment('segment:ui-learning');
  assert.equal(learned.outcome.status, 'COMPOSED');
  const versionId = learned.outcome.versionId;
  assert.ok(versionId);
  assert.equal(loop.getState().appliedPublications, 0);

  // Before activation: only RESULT (not published) is visible.
  const resultSync = notifications.sync(rig.tick);
  assert.equal(resultSync.code, 'UPDATED');
  const beforeRows = notifications.rows();
  assert.equal(beforeRows.some((row) => row.state === 'PUBLISHED'), false);
  const resultRow = beforeRows.find((row) => row.state === 'RESULT');
  assert.ok(resultRow);
  assert.equal(resultRow.text, 'candidate validat, nu publicat');
  assert.equal(resultRow.published, false);
  assert.equal(resultRow.dataAttributes['data-published'], 'false');
  const beforeText = collectText(doc.getElementById('learning-notifications'));
  assert.match(beforeText, /candidate validat, nu publicat/);
  assert.equal(beforeText.includes('profil publicat'), false);
  assert.equal(doc.getElementById('learning-notifications').children[0].getAttribute('data-published'), 'false');

  // Open the panel: explanations render the consumed keys and values.
  const opened = host.open('learning', { tick: rig.tick });
  assert.equal(opened.ok, true);
  const explanation = loop.listExplanations()[0];
  assert.ok(explanation);
  assert.equal(explanation.status, 'CHANGED');
  assert.equal(explanation.versionId, versionId);
  const changesNode = doc.getElementById('learning-explanations');
  assert.equal(changesNode.getAttribute('data-frame-status'), 'CHANGED');
  assert.equal(changesNode.getAttribute('data-frame-version-id'), versionId);
  const explanationText = collectText(changesNode);
  assert.match(explanationText, /speed_delta_urban/);
  const change = explanation.changes[0];
  assert.match(explanationText, new RegExp(`${change.previousValue} m/s → ${change.nextValue} m/s`));
  assert.match(explanationText, /episode/);
  assert.match(explanationText, new RegExp(change.contexts[0]));
  assert.match(explanationText, new RegExp(change.sourceSegments[0]));
  assert.match(explanationText, new RegExp(change.confidence));
  assert.equal(explanationText.includes('profil publicat'), false);
  assert.equal(doc.getElementById('learning-explanation-0').getAttribute('data-published'), 'false');
  assert.equal(doc.getElementById('learning-explanation-0').getAttribute('data-version-id'), versionId);

  // Tick once: activation applies and emits a real PUBLISHED notification.
  const advance = rig.advanceTicks(1);
  assert.equal(advance.loop.applied, true);
  assert.equal(advance.loop.publication.versionId, versionId);
  assert.equal(loop.getLastPublication().versionId, versionId);
  assert.equal(loop.getLastPublication().published, true);
  assert.equal(loop.getState().appliedPublications, 1);
  const afterRows = notifications.rows();
  const publishedRow = afterRows.find((row) => row.state === 'PUBLISHED');
  assert.ok(publishedRow);
  assert.equal(publishedRow.published, true);
  assert.equal(publishedRow.versionId, versionId);
  assert.equal(publishedRow.publication.versionId, versionId);
  assert.equal(publishedRow.dataAttributes['data-published'], 'true');
  const publishedNode = notifications.section.children.find((node) => node.getAttribute('data-state') === 'PUBLISHED');
  assert.ok(publishedNode);
  assert.equal(publishedNode.getAttribute('data-published'), 'true');
  assert.match(collectText(publishedNode), /profil publicat/);
  assert.match(collectText(publishedNode), new RegExp(versionId));
  assert.equal(rig.fleet.states.get('vehicle:ui:0').appliedProfileVersion, versionId);
  assert.equal(rig.fleet.states.get('vehicle:ui:1').appliedProfileVersion, versionId);
  assert.equal(rig.barrier.getState().activeVersionId, versionId);
  assert.equal(rig.barrier.getState().baseVersionId, versionId);
  assert.equal(rig.barrier.getState().learningEpoch, 0, 'learning activation does not rotate epoch');

  // The panel refresh now reads the real new active version and store history.
  const refreshed = host.update(rig.tick + LEARNING_UI_REFRESH_TICKS);
  assert.notEqual(refreshed.code, PANEL_REFRESH_CODES.READ_FAILED);
  assert.equal(doc.getElementById('learning-active-version').textContent, versionId);
  const historyRows = doc.getElementById('learning-history').children;
  assert.ok(historyRows.length >= 2);
  assert.equal(historyRows[historyRows.length - 1].getAttribute('data-version-id'), versionId);
  assert.equal(historyRows[historyRows.length - 1].getAttribute('data-active'), 'true');
  assert.equal(store.getVersion(versionId).profileId, PROFILE_ID);
  assert.equal(rig.progressSentinel.xp, 123);
  assert.equal(rig.progressSentinel.missions.length, 1);
  host.handleKey('Escape');
  panel.close();
  assert.equal(doc.globalListenerAdds, 0);
});

/* -------------------------------------------------------------------------- */
/* MANUAL_TUNING sliders with confirmation and refusals                       */
/* -------------------------------------------------------------------------- */

test('manual tuning sliders create MANUAL_TUNING versions with no evidence/XP and refuse no-diff/cancel/stale', () => {
  const rig = createUiRig();
  const { panel, host, doc, store, service, manualTuning } = rig;
  const document = doc;
  host.open('learning', { tick: rig.tick });
  const status = () => panel.status.textContent;
  const applyButton = () => document.getElementById('learning-manual-apply');
  const cancelButton = () => document.getElementById('learning-manual-cancel');
  const versionsBefore = store.listVersions().length;

  // No differences: first click confirms, second surfaces NO_DIFFERENCES.
  applyButton().click();
  assert.equal(applyButton().getAttribute('data-confirming'), 'true');
  assert.match(status(), /CONFIRM MANUALAPPLY/);
  assert.match(status(), /no evidence and no XP/);
  assert.equal(store.listVersions().length, versionsBefore);
  applyButton().click();
  assert.match(status(), /NO_DIFFERENCES/);
  assert.equal(service.getLastManualResult().status, MANUAL_TUNING_STATUSES.NO_DIFFERENCES);
  assert.equal(service.getLastManualResult().ok, false);
  assert.equal(store.listVersions().length, versionsBefore);

  // Cancel without differences is refused with the real code, creating no version.
  cancelButton().click();
  assert.match(status(), /CANCEL_WITHOUT_DIFFERENCES/);
  assert.equal(service.getLastManualResult().status, 'REJECTED');
  assert.equal(service.getLastManualResult().code, MANUAL_TUNING_REASONS.CANCEL_WITHOUT_DIFFERENCES);
  assert.equal(store.listVersions().length, versionsBefore);

  // Stage a slider change through the native range input.
  const slider = document.getElementById('learning-slider-speed_delta_urban');
  slider.value = '3';
  slider.dispatchEvent('input');
  assert.equal(service.getLastManualResult().status, MANUAL_TUNING_STATUSES.DRAFT);
  assert.equal(service.getActiveDraft().baseVersionId, BASE_VERSION);
  assert.equal(service.getActiveDraft().values.speed_delta_urban, 3);
  assert.match(document.getElementById('learning-slider-value-speed_delta_urban').textContent, /3 m\/s/);
  assert.equal(document.getElementById('learning-slider-speed_delta_urban').parentNode.getAttribute('data-changed'), 'true');
  assert.equal(service.getLastManualResult().xpDelta, 0);
  assert.equal(service.getLastManualResult().evidenceWrites, 0);

  // Cancel with differences clears the draft and creates nothing.
  cancelButton().click();
  assert.match(status(), /CANCELLED/);
  assert.equal(service.getActiveDraft(), null);
  assert.equal(service.getLastManualResult().status, MANUAL_TUNING_STATUSES.CANCELLED);
  assert.equal(service.getLastManualResult().versionCreated, false);
  assert.equal(service.getLastManualResult().xpDelta, 0);
  assert.equal(service.getLastManualResult().evidenceWrites, 0);
  assert.equal(service.getLastManualResult().observationEntries, 0);
  assert.equal(service.getLastManualResult().progressionCalls, 0);
  assert.equal(store.listVersions().length, versionsBefore);

  // Stage and apply with confirmation: creates one real MANUAL_TUNING version.
  slider.value = '2.5';
  slider.dispatchEvent('input');
  applyButton().click();
  assert.equal(applyButton().getAttribute('data-confirming'), 'true');
  applyButton().click();
  const pending = service.getLastManualResult();
  assert.equal(pending.ok, true);
  assert.equal(pending.status, MANUAL_TUNING_STATUSES.PENDING);
  assert.equal(pending.versionCreated, true);
  assert.equal(pending.origin, PROFILE_VALUE_ORIGINS.MANUAL_TUNING);
  assert.equal(pending.provenance, PROFILE_VALUE_ORIGINS.MANUAL_TUNING);
  assert.equal(pending.xpGranted, 0);
  assert.equal(pending.xpDelta, 0);
  assert.equal(pending.missionsCompleted, 0);
  assert.equal(pending.learningJobsCreated, 0);
  assert.equal(pending.evidenceWrites, 0);
  assert.equal(pending.observationEntries, 0);
  assert.equal(pending.progressionCalls, 0);
  const manualVersionId = pending.versionId;
  assert.ok(manualVersionId);
  assert.equal(pending.version.delta.changes.length, 1);
  assert.equal(pending.version.delta.changes[0].key, 'speed_delta_urban');
  assert.equal(pending.version.delta.changes[0].oldValue, 0);
  assert.equal(pending.version.delta.changes[0].newValue, 2.5);
  assert.equal(pending.version.delta.changes[0].evidence, null);
  assert.equal(service.getActiveDraft(), null);
  assert.equal(store.listVersions().length, versionsBefore + 1);
  const storedManual = store.getVersion(manualVersionId);
  assert.equal(storedManual.provenance.origin, PROFILE_VALUE_ORIGINS.MANUAL_TUNING);
  assert.equal(storedManual.provenance.operation, 'MANUAL_TUNING');
  assert.equal(storedManual.delta.changes[0].evidence, null);
  assert.equal(storedManual.parentVersionId, BASE_VERSION);
  assert.equal(JSON.stringify(storedManual).includes('observations'), false);

  // Resolve at the tick boundary: barrier commits epoch rotation, then activation applies.
  const resolved = rig.advanceTicks(1);
  assert.equal(resolved.manualResolution.status, MANUAL_TUNING_STATUSES.APPLIED);
  assert.equal(resolved.manualResolution.versionId, manualVersionId);
  assert.equal(resolved.manualResolution.xpDelta, 0);
  assert.equal(resolved.manualResolution.evidenceWrites, 0);
  assert.equal(resolved.manualResolution.observationEntries, 0);
  assert.equal(resolved.manualResolution.progressionCalls, 0);
  assert.equal(rig.barrier.getState().baseVersionId, manualVersionId);
  assert.equal(rig.barrier.getState().activeVersionId, manualVersionId);
  assert.equal(rig.barrier.getState().learningEpoch, 1);
  const applied = rig.advanceTicks(1);
  assert.equal(applied.loop.applied, true);
  assert.equal(applied.loop.publication.versionId, manualVersionId);
  const publishedRow = rig.notifications.rows().find((row) => row.state === 'PUBLISHED');
  assert.ok(publishedRow);
  assert.equal(publishedRow.versionId, manualVersionId);
  assert.equal(publishedRow.published, true);
  assert.equal(rig.fleet.states.get('vehicle:ui:0').appliedProfileVersion, manualVersionId);

  // Stale base: stage against the current base, then restore the older base.
  const staleSlider = document.getElementById('learning-slider-speed_delta_urban');
  staleSlider.value = '4';
  staleSlider.dispatchEvent('input');
  const staleDraft = service.getActiveDraft();
  assert.equal(staleDraft.baseVersionId, manualVersionId);
  const restore = service.restore(BASE_VERSION);
  assert.equal(restore.ok, true);
  assert.equal(restore.status, 'PENDING');
  assert.equal(restore.progressionCalls, 0);
  rig.advanceTicks(2);
  assert.equal(rig.barrier.getState().activeVersionId, BASE_VERSION);
  const staleRead = rig.service.read({ tick: rig.tick });
  assert.equal(staleRead.manual.draftStale, true);
  assert.equal(staleRead.manual.draft.staleReason, MANUAL_TUNING_REASONS.STALE_BASE);
  const versionsBeforeStaleApply = store.listVersions().length;
  applyButton().click();
  applyButton().click();
  assert.match(status(), /STALE_BASE/);
  const staleResult = service.getLastManualResult();
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.code, MANUAL_TUNING_REASONS.STALE_BASE);
  assert.equal(staleResult.status, MANUAL_TUNING_STATUSES.STALE_BASE);
  assert.equal(staleResult.versionCreated, false);
  assert.equal(staleResult.xpDelta, 0);
  assert.equal(staleResult.evidenceWrites, 0);
  assert.equal(staleResult.progressionCalls, 0);
  assert.equal(store.listVersions().length, versionsBeforeStaleApply);
  cancelButton().click();
  assert.match(status(), /CANCELLED/);
  assert.equal(service.getActiveDraft(), null);

  // Out-of-range/invalid direct staging is refused with real domain codes.
  const invalidStage = rig.service.stageManualValue({ key: 'speed_delta_urban', value: 999 });
  assert.equal(invalidStage.ok, false);
  assert.equal(invalidStage.code, PROFILE_REASONS.VALUE_OUT_OF_RANGE);
  const unknownStage = rig.service.stageManualValue({ key: 'no_such_key', value: 1 });
  assert.equal(unknownStage.ok, false);
  assert.equal(unknownStage.code, PROFILE_REASONS.KEY_UNKNOWN);

  // Progress sentinel untouched by the whole flow.
  assert.equal(rig.progressSentinel.xp, 123);
  assert.equal(rig.progressSentinel.level, 4);
  assert.deepEqual(rig.progressSentinel.missions, ['m1']);
  host.handleKey('Escape');
  assert.equal(document.globalListenerAdds, 0);
});

/* -------------------------------------------------------------------------- */
/* Restore, reset style and new profile with real refusals                    */
/* -------------------------------------------------------------------------- */

test('restore, style reset and new profile use real barriers, keep progression untouched and show refusal reasons', () => {
  const rig = createUiRig();
  const { panel, host, doc, store, service, barrier, activation, loop, fleet } = rig;
  host.open('learning', { tick: rig.tick });
  const status = () => panel.status.textContent;
  const progressBefore = canonicalJSON(rig.progressSentinel);

  // Restoring the already-active version is a real no-op refusal code.
  const restoreButton = () => doc.getElementById('learning-restore-0');
  restoreButton().click();
  assert.equal(restoreButton().getAttribute('data-confirming'), 'true');
  assert.match(status(), /CONFIRM RESTORE/);
  assert.match(status(), /XP, missions and progression are untouched/);
  restoreButton().click();
  assert.match(status(), /ALREADY_ACTIVE/);
  assert.equal(rig.service.getLastProfileResult().status, 'ALREADY_ACTIVE');
  assert.equal(rig.service.getLastProfileResult().progressionCalls, 0);
  assert.equal(barrier.getState().learningEpoch, 0);

  // Unknown version is refused with the real code and no effect.
  const missing = panel.sendIntent('restore', { versionId: 'missing-version' });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'VERSION_NOT_FOUND');
  assert.match(status(), /VERSION_NOT_FOUND/);
  assert.equal(store.listVersions().length, 1);

  // Reset style when the base is already active refuses ALREADY_ACTIVE.
  doc.getElementById('learning-reset-style').click();
  assert.match(status(), /CONFIRM RESETSTYLE/);
  assert.match(status(), /XP, missions and progression are untouched/);
  doc.getElementById('learning-reset-style').click();
  assert.match(status(), /ALREADY_ACTIVE/);
  assert.equal(rig.service.getLastProfileResult().path, 'RESET_STYLE');
  assert.equal(rig.service.getLastProfileResult().progressionCalls, 0);

  // Create a manual version to make active != base, then reset style.
  const slider = doc.getElementById('learning-slider-speed_delta_urban');
  slider.value = '2';
  slider.dispatchEvent('input');
  doc.getElementById('learning-manual-apply').click();
  doc.getElementById('learning-manual-apply').click();
  const manualVersionId = rig.service.getLastManualResult().versionId;
  assert.ok(manualVersionId);
  rig.advanceTicks(2);
  assert.equal(barrier.getState().activeVersionId, manualVersionId);
  const firstPublished = rig.notifications.rows().find((row) => row.state === 'PUBLISHED');
  assert.ok(firstPublished, 'the first real activation produces a PUBLISHED notification row');
  assert.equal(firstPublished.published, true);
  assert.equal(firstPublished.versionId, manualVersionId);
  assert.equal(firstPublished.publication.versionId, manualVersionId);
  assert.equal(firstPublished.dataAttributes['data-published'], 'true');
  const versionsBeforeReset = store.listVersions().length;
  const historyBeforeReset = store.listVersions().map((version) => `${version.versionId}:${version.checksum}`).join('|');

  doc.getElementById('learning-reset-style').click();
  assert.match(status(), /CONFIRM RESETSTYLE/);
  assert.match(status(), /without creating a learned version/);
  doc.getElementById('learning-reset-style').click();
  const pendingReset = rig.service.getLastProfileResult();
  assert.equal(pendingReset.status, 'PENDING');
  assert.equal(pendingReset.path, 'RESET_STYLE');
  assert.equal(pendingReset.progressionCalls, 0);
  rig.advanceTicks(2);
  const committedReset = rig.service.getLastProfileResult();
  assert.equal(committedReset.status, 'COMMITTED');
  assert.equal(committedReset.path, 'RESET_STYLE');
  assert.equal(committedReset.storeEffect, 'NONE');
  assert.equal(committedReset.progressionCalls, 0);
  assert.equal(committedReset.versionId, BASE_VERSION);
  assert.equal(committedReset.learningEpoch, 2);
  assert.equal(barrier.getState().activeVersionId, BASE_VERSION);
  assert.equal(barrier.getState().baseVersionId, BASE_VERSION);
  assert.equal(store.listVersions().length, versionsBeforeReset, 'reset style creates no version');
  assert.equal(
    store.listVersions().map((version) => `${version.versionId}:${version.checksum}`).join('|'),
    historyBeforeReset,
    'reset style preserves immutable history and checksums',
  );
  assert.equal(fleet.states.get('vehicle:ui:0').appliedProfileVersion, BASE_VERSION);
  assert.equal(rig.progressSentinel.xp, 123);
  assert.equal(rig.progressSentinel.level, 4);
  assert.deepEqual(rig.progressSentinel.missions, ['m1']);
  assert.equal(canonicalJSON(rig.progressSentinel), progressBefore);

  // Reset again is ALREADY_ACTIVE; no barrier opens.
  doc.getElementById('learning-reset-style').click();
  doc.getElementById('learning-reset-style').click();
  assert.match(status(), /ALREADY_ACTIVE/);
  assert.equal(rig.service.getLastProfileResult().progressionCalls, 0);

  // New profile: explicit input, confirmation and real initial base creation.
  const oldProfileVersions = store.listVersions(PROFILE_ID).map((version) => `${version.versionId}:${version.checksum}`);
  const input = doc.getElementById('learning-new-profile-id');
  input.value = 'profile-ui-second';
  input.dispatchEvent('input');
  doc.getElementById('learning-new-profile').click();
  assert.match(status(), /CONFIRM NEWPROFILE/);
  assert.match(status(), /Existing profile histories stay untouched/);
  doc.getElementById('learning-new-profile').click();
  const pendingNew = rig.service.getLastProfileResult();
  assert.equal(pendingNew.ok, true);
  assert.equal(pendingNew.status, 'PENDING');
  assert.equal(pendingNew.profileId, 'profile-ui-second');
  assert.equal(pendingNew.progressionCalls, 0);
  const newVersionId = pendingNew.versionId;
  assert.ok(newVersionId);
  const newBase = store.getVersion(newVersionId);
  assert.equal(newBase.profileId, 'profile-ui-second');
  assert.equal(newBase.parentVersionId, null);
  assert.equal(newBase.depth, 0);
  assert.equal(newBase.provenance.origin, 'BASE');
  assert.equal(Object.keys(newBase.parameters).length, V1_PARAMETER_KEYS.length);
  assert.equal(newBase.parameters.speed_delta_urban, 0);
  assert.deepEqual(store.listVersions(PROFILE_ID).map((version) => `${version.versionId}:${version.checksum}`), oldProfileVersions);

  const commit = rig.advanceTicks(1);
  assert.equal(commit.profileResolution.ok, true);
  assert.equal(commit.profileResolution.status, 'COMMITTED');
  assert.equal(commit.profileResolution.profileId, 'profile-ui-second');
  assert.equal(commit.profileResolution.progressionCalls, 0);
  assert.equal(barrier.getState().profileId, 'profile-ui-second');
  assert.equal(barrier.getState().activeVersionId, newVersionId);
  assert.equal(barrier.getState().learningEpoch, 3);
  assert.equal(activation.profileId, 'profile-ui-second');
  assert.equal(loop.getContext().profileId, 'profile-ui-second');
  assert.equal(loop.getContext().baseVersionId, newVersionId);

  const appliedCountBefore = loop.getState().appliedPublications;
  const applied = rig.advanceTicks(1);
  assert.equal(applied.loop.applied, true);
  assert.equal(applied.loop.publication.versionId, newVersionId);
  assert.equal(applied.loop.publication.profileId, 'profile-ui-second');
  assert.equal(applied.loop.publication.published, true);
  assert.equal(loop.getLastPublication().versionId, newVersionId);
  assert.equal(loop.getState().appliedPublications, appliedCountBefore + 1);
  assert.equal(fleet.states.get('vehicle:ui:0').appliedProfileVersion, newVersionId);
  assert.equal(fleet.states.get('vehicle:ui:1').appliedProfileVersion, newVersionId);
  // The notification feed deduplicates the same fallback segment/job/state
  // within its 30 s window; the previously visible PUBLISHED row remains a
  // real activation payload and never gets a fabricated version id.
  for (const row of rig.notifications.rows()) {
    if (row.state === 'PUBLISHED') {
      assert.equal(row.published, true);
      assert.equal(row.publication.published, true);
      assert.equal(row.publication.versionId, row.versionId);
    }
  }
  assert.ok(rig.notifications.rows().some((row) => row.state === 'STALE' && row.originalState === 'PUBLISHED' && row.published === false),
    'old-epoch notifications are reclassified STALE with published=false');

  // Panel refresh shows the new profile and its single base history row.
  host.update(rig.tick + LEARNING_UI_REFRESH_TICKS);
  assert.equal(doc.getElementById('learning-profile-id').textContent, 'profile-ui-second');
  assert.equal(doc.getElementById('learning-active-version').textContent, newVersionId);
  assert.equal(doc.getElementById('learning-base-version').textContent, newVersionId);
  assert.equal(doc.getElementById('learning-history').children.length, 1);
  assert.match(collectText(doc.getElementById('learning-history')), /\(base\)/);
  assert.deepEqual(store.listVersions(PROFILE_ID).map((version) => `${version.versionId}:${version.checksum}`), oldProfileVersions);
  assert.equal(canonicalJSON(rig.progressSentinel), progressBefore);

  // Replaying the just-committed new-profile request is a real ALREADY_ACTIVE
  // no-op; switching to another existing profile requires a host-pinned
  // barrier and is refused before any write.
  const versionsBeforeDuplicate = store.listVersions().length;
  const duplicateInput = doc.getElementById('learning-new-profile-id');
  duplicateInput.value = 'profile-ui-second';
  duplicateInput.dispatchEvent('input');
  doc.getElementById('learning-new-profile').click();
  doc.getElementById('learning-new-profile').click();
  assert.match(status(), /ALREADY_ACTIVE/);
  assert.equal(rig.service.getLastProfileResult().ok, true);
  assert.equal(rig.service.getLastProfileResult().status, 'ALREADY_ACTIVE');
  assert.equal(rig.service.getLastProfileResult().progressionCalls, 0);
  assert.equal(store.listVersions().length, versionsBeforeDuplicate);

  const oldProfileInput = doc.getElementById('learning-new-profile-id');
  oldProfileInput.value = 'profile-ui';
  oldProfileInput.dispatchEvent('input');
  doc.getElementById('learning-new-profile').click();
  doc.getElementById('learning-new-profile').click();
  assert.match(status(), /HOST_PINNED_BARRIER_REQUIRED/);
  assert.equal(rig.service.getLastProfileResult().ok, false);
  assert.equal(rig.service.getLastProfileResult().code, PROFILE_REASONS.HOST_PINNED_BARRIER_REQUIRED);
  assert.equal(rig.service.getLastProfileResult().progressionCalls, 0);
  assert.equal(store.listVersions().length, versionsBeforeDuplicate);

  assert.equal(canonicalJSON(rig.progressSentinel), progressBefore);
  host.handleKey('Escape');
  assert.equal(doc.globalListenerAdds, 0);
});

/* -------------------------------------------------------------------------- */
/* Determinism                                                                */
/* -------------------------------------------------------------------------- */

test('read models and a confirmed manual tuning flow replay deterministically', () => {
  const run = () => {
    const rig = createUiRig();
    const statuses = [];
    rig.host.open('learning', { tick: rig.tick });
    const slider = rig.doc.getElementById('learning-slider-following_min_gap');
    slider.value = '2.5';
    slider.dispatchEvent('input');
    statuses.push(rig.service.getLastManualResult().status);
    rig.doc.getElementById('learning-manual-apply').click();
    statuses.push(rig.panel.status.textContent.replace(/[0-9a-f]{16}/g, 'HASH'));
    rig.doc.getElementById('learning-manual-apply').click();
    const manual = rig.service.getLastManualResult();
    rig.advanceTicks(2);
    statuses.push(manual.status);
    statuses.push(manual.versionId);
    const read = rig.service.read({ tick: rig.tick });
    rig.host.handleKey('Escape');
    return {
      statuses,
      manualCode: manual.code,
      progressionCalls: manual.progressionCalls,
      xpDelta: manual.xpDelta,
      evidenceWrites: manual.evidenceWrites,
      versionOrigin: manual.version ? manual.version.provenance.origin : null,
      activeVersionId: read.profile.activeVersionId,
      baseVersionId: read.profile.baseVersionId,
      learningEpoch: read.profile.learningEpoch,
      historyIds: read.profile.history.rows.map((row) => row.versionId),
      sliderKeys: read.manual.sliders.map((row) => row.key),
      reservedKey: read.profile.keyRows.find((row) => row.key === 'yellow_stop_probability').text,
      explanationStatus: read.explanations.status,
      keyListeners: rig.service.stats().keyListeners,
    };
  };
  const first = run();
  const second = run();
  assertCanonicalEqual(first, second);
  assert.equal(first.statuses[0], 'DRAFT');
  assert.equal(first.statuses[2], 'PENDING');
  assert.equal(first.progressionCalls, 0);
  assert.equal(first.xpDelta, 0);
  assert.equal(first.evidenceWrites, 0);
  assert.equal(first.versionOrigin, 'MANUAL_TUNING');
  assert.equal(first.keyListeners, 0);
});
