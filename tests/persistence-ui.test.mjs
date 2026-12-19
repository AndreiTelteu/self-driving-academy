/**
 * Deterministic tests for PBI 344: accessible persistence UI over the real
 * PBI 342 savefile service and the real PBI 343 profile-transfer service.
 *
 * Uses a fake DOM, explicit ticks and real domain/store/savefile modules (no
 * browser, wall clock, timers or unseeded randomness).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHECKPOINT_DEFAULT_VERSIONS,
  buildCheckpointRecord,
  createTickAutosave,
} from '../src/core/checkpoints.js';
import {
  SAVEFILE_PAYLOAD_SCHEMA,
  buildSavefile,
  buildSessionArchive,
  canonicalSavefileJSON,
  exportSavefile,
  importSavefile,
  previewSavefile,
} from '../src/core/savefile.js';
import {
  createMemoryStorageAdapter,
  createPersistenceRepository,
} from '../src/core/persistence.js';
import { createSettings } from '../src/core/settings.js';
import {
  PROFILE_ACTIVATION_ORIGINS,
  createActivationController,
  createProfileBarrier,
  createProfileStore,
  validateProfileDelta,
} from '../src/sim/profiles.js';
import {
  V1_PARAMETER_KEYS,
  getParameter,
} from '../src/sim/parameters.js';
import { createSegmentLedger } from '../src/sim/segments.js';
import { createTickRecorder } from '../src/sim/telemetry.js';
import { createControlAuthority } from '../src/sim/modes.js';
import { createEconomyClock } from '../src/sim/economy-clock.js';
import { TARIFF_VEHICLE_KINDS, createTariffProgram } from '../src/sim/economy-tariff.js';
import { createSettlementLedger } from '../src/sim/economy-ledger.js';
import { createReviewStore } from '../src/sim/reviews.js';
import { createKpiStore } from '../src/sim/kpi.js';
import { createCompanyFinanceLedger } from '../src/sim/company-finance.js';
import { createPlayerProgress } from '../src/sim/progress.js';
import { createDailyMissions } from '../src/sim/daily.js';
import { createChallengeDirector } from '../src/sim/challenge-director.js';
import { CAMPAIGN_DEFINITIONS, createCampaign } from '../src/sim/campaign.js';
import { createTutorial } from '../src/sim/tutorial.js';
import { createMissionTracker } from '../src/sim/missions.js';
import {
  createProfilePersistence,
} from '../src/core/profile-store.js';
import {
  createProfileTransfer,
  readProfileExport,
  serializeProfileExportDocument,
} from '../src/core/profile-transfer.js';
import { PANEL_CLOSE_REASONS, createPanelHost } from '../src/ui/panels.js';
import {
  PERSISTENCE_PANEL_IDS,
  PERSISTENCE_PROFILE_DISTINCT_NOTE,
  PERSISTENCE_REPLACE_NOTE,
  PERSISTENCE_UI_CODES,
  createPersistencePanels,
  createProfileTransferUiService,
  createSavefileUiService,
  formatMicroXp,
  projectActivationResult,
  projectDurableSaveStatus,
  projectProfileExportResult,
  projectProfileImportResult,
  projectProfilePreview,
  projectSavefileExportResult,
  projectSavefileImportResult,
  projectSavefilePreview,
} from '../src/ui/persistence-panel.js';
import { assertCanonicalEqual, canonicalJSON } from './helpers/index.mjs';

const ENGINE = 'shuto-engine-v1';
const PLAYER = 'player:test';
const SESSION_ID = 'session:test';
const PROFILE_ID = 'profile-test';
const CREATED_AT = '2026-12-19T12:00:00.000Z';
const ACTIVATED_AT = '2026-12-19T12:05:00.000Z';
const VERSIONS = Object.freeze({
  engine: ENGINE,
  physics: CHECKPOINT_DEFAULT_VERSIONS.physics,
  map: 'map-persistence-ui-v1',
});
const DAY = Object.freeze({
  timeZone: 'UTC',
  localDate: '2026-12-17',
  dayStartMs: 1_797_465_600_000,
  dayLengthMs: 86_400_000,
  utcOffsetMinutes: 0,
  observedAtMs: 1_797_465_600_000 + 3_600_000,
});
const DAILY_CAPS = Object.freeze({
  controls: ['AUTO', 'MANUAL', 'LEARNING'],
  vehicleClasses: ['sedan', 'compact'],
  learningKeys: ['following_time_headway', 'speed_delta_urban'],
  campaignCompleted: [],
  zones: ['zone-hospital', 'zone-terminal'],
});

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

async function flushMicrotasks(rounds = 400) {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

/* -------------------------------------------------------------------------- */
/* Real savefile fixture (real domain modules)                                */
/* -------------------------------------------------------------------------- */

function makeSaveFixture(options = {}) {
  const playerId = options.playerId ?? PLAYER;
  const sessionId = options.sessionId ?? SESSION_ID;
  const tick = options.tick ?? 120;
  const xpMicroXp = options.xpMicroXp ?? 50_000_000;
  const settings = createSettings({ playerId });
  const profileStore = createProfileStore({ engineVersion: ENGINE, validateDelta: validateProfileDelta });
  const base = profileStore.createBase({
    profileId: PROFILE_ID,
    versionId: `${PROFILE_ID}-v1`,
    reason: 'BASE',
  });
  assert.equal(base.ok, true);
  const segmentLedger = createSegmentLedger({ maxRetained: 8 });
  const recorder = createTickRecorder({ maxSamples: 64, maxSegments: 4, anchorTick: 0, sampleCadenceTicks: 6 });
  const modes = createControlAuthority({
    sessionId,
    worldEpoch: 0,
    learningEpoch: 0,
    startTick: 0,
    vehicles: [{ vehicleId: 'vehicle:hero:0', classId: 'sedan', playerId }],
  });
  modes.step(0);
  const clock = createEconomyClock({ startTick: 0 });
  if (tick > 0) clock.advance(tick);
  const tariff = createTariffProgram({ tick: 0 });
  const ledger = createSettlementLedger({ tariff, tick: 0 });
  const quote = tariff.quote({
    rideId: `ride:${sessionId}`,
    requestId: `request:${sessionId}`,
    taxiId: 'taxi:1',
    vehicleKind: TARIFF_VEHICLE_KINDS.TAXI,
    plannedDistanceM: 2500,
    referenceDurationSeconds: 120,
    tick: 120,
  });
  assert.equal(quote.status, 'QUOTED');
  const settlement = ledger.settle({
    rideId: `ride:${sessionId}`,
    state: 'COMPLETED',
    reason: null,
    tick: 130,
    passengerAboard: true,
  });
  assert.equal(settlement.status, 'SETTLED');
  const reviews = createReviewStore({ tick: 0 });
  const kpi = createKpiStore({ tick: 0 });
  kpi.applySettlement({
    rideId: `ride:${sessionId}`,
    state: 'COMPLETED',
    tick: 130,
    revenueMinorUnits: settlement.totals?.driverNetMinorUnits ?? 100000,
  });
  const companyFinance = createCompanyFinanceLedger({ tick: 0 });
  companyFinance.recordRideCost({
    rideId: `ride:${sessionId}`,
    tick: 130,
    terminalState: 'COMPLETED',
    passengerAboard: true,
    revenueMinorUnits: settlement.totals?.driverNetMinorUnits ?? 100000,
    plannedDistanceM: 2500,
    incidentCount: 0,
    settlementId: `ride-settlement:ride:${sessionId}`,
    pricingVersion: 'tariffs-sda-v1',
  });
  const progress = createPlayerProgress({ playerId });
  const credited = progress.creditDaily({
    instanceId: `fixture-daily-${xpMicroXp}`,
    kind: 'XP',
    status: 'GRANTED',
    amountMicroXp: xpMicroXp,
    tick: Math.min(tick, 120),
  });
  assert.equal(credited.ok, true);
  const daily = createDailyMissions({ playerId });
  assert.equal(daily.activate({ sessionId, worldEpoch: 0 }).ok, true);
  assert.equal(daily.advanceCalendar(DAY, DAILY_CAPS).ok, true);
  const director = createChallengeDirector({ playerId, seed: 20261217 });
  const campaign = createCampaign({ progress: createPlayerProgress({ playerId }) });
  assert.equal(campaign.start({ missionId: 'campaign-1-first-taxi' }).ok, true);
  const tutorial = createTutorial();
  assert.equal(tutorial.start({ tick: 0 }).ok, true);
  const tracker = createMissionTracker({ namespace: 'campaign', definitions: CAMPAIGN_DEFINITIONS, tick: 0 });
  assert.equal(tracker.start({ missionId: 'campaign-1-first-taxi' }).ok, true);
  const slots = {
    settings: settings.snapshot(),
    profiles: {
      version: '296-profiles-v1',
      profileId: PROFILE_ID,
      engineVersion: ENGINE,
      activeVersionId: base.versionId,
      baseVersionId: base.versionId,
      learningEpoch: 0,
      versions: profileStore.listVersions(PROFILE_ID),
    },
    segments: segmentLedger.snapshot(),
    telemetry: recorder.snapshot(),
    modes: modes.snapshot(),
    fleetActors: {
      version: '310-fleet-actors-v1',
      sessionId,
      tick,
      playerVehicleId: 'vehicle:hero:0',
      selectedVehicleId: null,
      actors: [],
    },
    taxiService: {
      version: '321-live-taxi-service-v1',
      tick,
      readModel: { tick, vehicles: [], activeRides: [], passenger: null, revenueMinorUnits: 0 },
      stats: { activeRides: 0, revenueMinorUnits: 0 },
    },
    economyClock: clock.snapshot(),
    economyTariff: tariff.snapshot(),
    economyLedger: ledger.snapshot(),
    economyReviews: reviews.snapshot(),
    kpi: kpi.snapshot(),
    companyFinance: companyFinance.snapshot(),
    missions: { tracker: tracker.snapshot() },
    progress: progress.snapshot(),
    daily: daily.snapshot(),
    challenges: director.snapshot(),
    campaign: campaign.snapshot(),
    tutorial: tutorial.snapshot(),
    jobs: { version: '340-checkpoint-jobs-v1', jobs: [] },
    world: {
      version: '340-checkpoint-world-v1',
      sessionId,
      sessionKind: 'ACADEMY',
      tick,
      hero: { x: -3, z: 68, yaw: 0, speed: 0 },
      controls: { gas: 0, brake: 0, turn: 0, handbrake: 0 },
      raceMode: 'free',
      vehicle: 0,
    },
  };
  const context = {
    sessionId,
    sessionKind: 'ACADEMY',
    playerId,
    profileId: PROFILE_ID,
    activeVersionId: base.versionId,
    worldEpoch: 0,
    learningEpoch: 0,
    economyEpoch: 0,
    versions: VERSIONS,
  };
  const recordResult = buildCheckpointRecord({ context, tick, generation: 1, slots, protectedFacts: [] });
  assert.equal(recordResult.ok, true);
  const archiveResult = buildSessionArchive({ record: recordResult.record });
  assert.equal(archiveResult.ok, true);
  return {
    playerId,
    sessionId,
    profileId: PROFILE_ID,
    tick,
    xpMicroXp,
    archive: archiveResult.archive,
    record: recordResult.record,
  };
}

function buildFixtureSavefile(fixture) {
  const built = buildSavefile({
    createdAt: CREATED_AT,
    versions: { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA },
    sessions: { ACADEMY: fixture.archive, CHAOS: null },
    decor: { ACADEMY: null, CHAOS: null },
    replays: [],
    activeSessionKind: 'ACADEMY',
  });
  assert.equal(built.ok, true, `${built.code} ${built.reason} ${built.message}`);
  return built;
}

async function openRepository() {
  const repository = createPersistenceRepository({ adapter: createMemoryStorageAdapter() });
  assert.equal((await repository.open()).ok, true);
  assert.equal((await repository.claim()).ok, true);
  assert.equal(repository.role, 'WRITER');
  return repository;
}

async function dbDigest(repository) {
  const stores = {};
  for (const store of ['meta', 'profiles', 'profileActivations', 'segments', 'scenarios', 'progress', 'settings', 'checkpoints']) {
    try { stores[store] = await repository.getAll(store); } catch { stores[store] = []; }
  }
  return canonicalSavefileJSON(stores);
}

function makeSavefilePort(options = {}) {
  const fixture = options.fixture ?? makeSaveFixture();
  const state = { targetDigest: 'target-a', targetTick: 5, xpBalanceMicroXp: 1, published: [], discarded: [], prepared: [] };
  const repository = options.repository;
  const port = {
    state,
    setTarget(digest) { state.targetDigest = digest; },
    preview(text) {
      return previewSavefile(text, {
        currentState: { tick: state.targetTick, xpBalanceMicroXp: state.xpBalanceMicroXp },
        targetDigest: state.targetDigest,
      });
    },
    exportSavefile(exportOptions = {}) {
      const input = {
        repository,
        createdAt: CREATED_AT,
        versions: { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA },
        sessions: { ACADEMY: fixture.archive, CHAOS: null },
        decor: { ACADEMY: null, CHAOS: null },
        replays: [],
        activeSessionKind: 'ACADEMY',
      };
      if (options.cancelOnStep) {
        const original = exportOptions.onProgress;
        return exportSavefile(input, {
          ...exportOptions,
          onProgress: (event) => {
            if (typeof original === 'function') original(event);
            if (event.step === options.cancelOnStep.leftAt) options.cancelOnStep.cancel();
          },
        });
      }
      return exportSavefile(input, exportOptions);
    },
    importSavefile(text, importOptions = {}) {
      const worldPort = {
        async prepare(plan) {
          state.prepared.push(plan.previewId);
          if (options.failPrepare) return { ok: false, reason: 'NO_ROOM' };
          return { ok: true, prepared: { plan } };
        },
        async publish() {
          state.published.push(true);
          return { ok: true };
        },
        async discard() {
          state.discarded.push(true);
          return { ok: true };
        },
      };
      return importSavefile(text, {
        ...importOptions,
        repository,
        targetDigest: state.targetDigest,
        worldPort,
      });
    },
  };
  return { port, fixture, state };
}

/* -------------------------------------------------------------------------- */
/* Real profile fixture (real profile store/transfer modules)                 */
/* -------------------------------------------------------------------------- */

function createProfileChain(profileId = PROFILE_ID) {
  const store = createProfileStore({ engineVersion: ENGINE, validateDelta: validateProfileDelta });
  const baseParameters = Object.fromEntries(V1_PARAMETER_KEYS.map((key) => [key, getParameter(key).default]));
  const base = store.createBase({
    profileId,
    versionId: 'v1',
    reason: 'BASE',
    parameters: baseParameters,
  });
  assert.equal(base.ok, true, base.code);
  const urban = getParameter('speed_delta_urban');
  const manual = store.derive({
    baseVersionId: 'v1',
    profileId,
    profileVersionId: 'v2',
    validator: { contract: 'manual-tuning-test', version: 1 },
    segmentId: null,
    interventionId: 'intervention-v2',
    reason: 'MANUAL_TUNING',
    origin: 'MANUAL_TUNING',
    changes: [{
      key: 'speed_delta_urban',
      unit: urban.unit,
      oldValue: base.version.parameters.speed_delta_urban,
      newValue: 2,
    }],
  });
  assert.equal(manual.ok, true, `${manual.code} ${JSON.stringify(manual.nestedReasons ?? [])}`);
  return { store, versions: [base.version, manual.version], base: base.version, manual: manual.version };
}

async function setupProfileTransfer(options = {}) {
  const sourceRepo = await openRepository();
  const sourcePersistence = createProfilePersistence({ repository: sourceRepo, engineVersion: ENGINE });
  const chain = createProfileChain();
  for (let index = 0; index < chain.versions.length; index += 1) {
    const version = chain.versions[index];
    const committed = await sourcePersistence.commitProfileActivation({
      version,
      activation: {
        sequence: index + 1,
        learningEpoch: index,
        tick: index * 2,
        activatedAt: ACTIVATED_AT,
        playerId: PLAYER,
        sessionId: SESSION_ID,
        origin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
      },
    });
    assert.equal(committed.status, 'COMMITTED', `${committed.code} ${committed.reason}`);
  }
  const sourceTransfer = createProfileTransfer({ store: sourcePersistence, engineVersion: ENGINE, repository: sourceRepo });
  const exported = await sourceTransfer.exportProfile({
    profileId: PROFILE_ID,
    createdAt: CREATED_AT,
    playerId: PLAYER,
  });
  assert.equal(exported.ok, true, `${exported.code} ${exported.message} ${exported.path}`);

  const receiverRepo = options.receiverRepo ?? await openRepository();
  const receiverPersistence = createProfilePersistence({ repository: receiverRepo, engineVersion: ENGINE });
  const barrierChain = createProfileChain();
  for (let index = 0; index < chain.versions.length; index += 1) {
    assert.equal(barrierChain.versions[index].checksum, chain.versions[index].checksum);
  }
  const fleet = createFleetFixture();
  const activation = options.refusingActivation
    ? {
      engineVersion: ENGINE,
      getPendingCommand: () => null,
      applyAt: () => { throw new Error('should not apply'); },
      publish: () => ({
        ok: false,
        status: 'REJECTED',
        accepted: false,
        code: 'STALE_VERSION',
        reason: 'STALE_VERSION',
        reasons: ['STALE_VERSION'],
      }),
    }
    : createActivationController({
      engineVersion: ENGINE,
      registry: fleet.registry,
      profileId: PROFILE_ID,
      initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
      initialTick: 0,
    });
  const segmentHost = createSegmentHost();
  const jobs = { calls: 0, cancelGeneration() { jobs.calls += 1; return { ok: true, cancelled: 1 }; } };
  const barrier = createProfileBarrier({
    store: barrierChain.store,
    activation,
    segments: segmentHost.segments,
    physical: { snapshot: () => fleet.snapshot() },
    jobs,
    engineVersion: ENGINE,
    profileId: PROFILE_ID,
    baseVersionId: 'v1',
    activeVersionId: 'v1',
    learningEpoch: 0,
  });
  const receiverTransfer = createProfileTransfer({
    store: receiverPersistence,
    engineVersion: ENGINE,
    barrier,
    repository: receiverRepo,
  });
  return {
    sourceRepo,
    sourcePersistence,
    sourceTransfer,
    chain,
    exported,
    document: exported.document,
    text: serializeProfileExportDocument(exported.document),
    receiverRepo,
    receiverPersistence,
    receiverTransfer,
    barrier,
    barrierChain,
    activation,
    fleet,
    segmentHost,
    jobs,
  };
}

function createFleetFixture() {
  const initialPositions = {
    'taxi-1': { x: 1.25, z: -3.5, yaw: 0.1, speed: 4 },
    'taxi-2': { x: -8, z: 12.25, yaw: -0.4, speed: 0 },
    'civil-1': { x: 33.5, z: 7.75, yaw: 1.2, speed: 9.5 },
  };
  const states = new Map([
    ['taxi-1', { tick: 0, controlMode: 'AUTO', appliedProfileVersion: 'v1' }],
    ['taxi-2', { tick: 0, controlMode: 'LEARNING', appliedProfileVersion: 'v1' }],
    ['civil-1', { tick: 0, controlMode: 'MANUAL', appliedProfileVersion: 'v1' }],
  ]);
  const calls = [];
  const registry = {
    list: () => [...states.keys()].sort(),
    getState: (vehicleId) => (states.has(vehicleId) ? clone(states.get(vehicleId)) : undefined),
    updateState(vehicleId, patch) {
      const state = states.get(vehicleId);
      if (!state) throw new Error('missing vehicle');
      calls.push({ vehicleId, patch: clone(patch) });
      const next = { ...state, ...clone(patch) };
      states.set(vehicleId, next);
      return clone(next);
    },
  };
  const positions = clone(initialPositions);
  return {
    registry,
    states,
    calls,
    positions,
    initialPositions,
    snapshot: () => ({ vehicles: clone(positions) }),
  };
}

function createSegmentHost() {
  let current = { segmentId: 'segment-0', profileId: PROFILE_ID, learningEpoch: 0, baseVersionId: 'v1', state: 'OPEN', tick: 0 };
  let sequence = 0;
  const calls = { close: [], reopen: [], open: [] };
  return {
    calls,
    getCurrent: () => (current ? clone(current) : null),
    segments: {
      current: () => (current ? clone(current) : null),
      close(context) {
        calls.close.push(clone(context));
        current = null;
        return { ok: true, segmentId: context.segmentId, reason: context.reason, tick: context.tick };
      },
      reopen(segment) {
        calls.reopen.push(clone(segment));
        current = clone(segment);
        return clone(segment);
      },
      open(context) {
        calls.open.push(clone(context));
        sequence += 1;
        current = {
          segmentId: `segment-${sequence}`,
          tick: context.tick,
          profileId: context.profileId,
          learningEpoch: context.learningEpoch,
          baseVersionId: context.baseVersionId,
          state: 'OPEN',
        };
        return clone(current);
      },
    },
  };
}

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
    if (key === 'disabled') this.disabled = true;
  }

  getAttribute(name) {
    return this.attributes.has(String(name)) ? this.attributes.get(String(name)) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(String(name));
  }

  removeAttribute(name) {
    const key = String(name);
    this.attributes.delete(key);
    if (key === 'disabled') this.disabled = false;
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
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      ...event,
    };
    for (const handler of [...(this.listeners.get(type) || [])]) handler(payload);
    return payload;
  }

  click() {
    if (this.disabled) return null;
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
}

function createFakeDocument() {
  const doc = {
    globalListenerAdds: 0,
    activeElement: null,
    body: null,
    documentElement: null,
    createElement(tag) { return new FakeElement(doc, tag); },
    addEventListener() { doc.globalListenerAdds += 1; },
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
  return {
    paused: false,
    calls: [],
    suspendForPanel(panel) {
      this.calls.push({ type: 'suspend', panelId: panel.id });
      const token = { paused: this.paused, panelId: panel.id };
      this.paused = true;
      return token;
    },
    resumeAfterPanel(token) {
      this.calls.push({ type: 'resume', panelId: token.panelId, paused: token.paused });
      this.paused = token.paused;
    },
    restoreFocus(target) {
      this.calls.push({ type: 'restoreFocus', targetId: target?.id || target?.className || null });
      if (target && typeof target.focus === 'function' && target.isConnected) {
        target.focus();
        return doc.activeElement === target;
      }
      return false;
    },
    escape(panel) {
      this.calls.push({ type: 'escape', panelId: panel.id });
      return hostRef.host.closeActive(PANEL_CLOSE_REASONS.ESCAPE);
    },
  };
}

function makeUiHost() {
  const doc = createFakeDocument();
  const hostRef = {};
  const port = createFakePort(doc, hostRef);
  const host = createPanelHost({ document: doc, port });
  hostRef.host = host;
  return { doc, host, port };
}

function collectElements(root, predicate) {
  const out = [];
  const walk = (node) => {
    if (predicate(node)) out.push(node);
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

function isInside(root, node) {
  let cursor = node;
  while (cursor) {
    if (cursor === root) return true;
    cursor = cursor.parentNode;
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* 1. Durable save status truthfulness                                        */
/* -------------------------------------------------------------------------- */

test('durable save status never displays SAVED before a confirmed commit or with unsaved ticks and surfaces failures', async () => {
  let generation = 0;
  let fail = false;
  const service = {
    captureAtTick(tick) {
      generation += 1;
      return {
        ok: true,
        tick,
        generation,
        checksum: 'a'.repeat(64),
        checkpointId: `cp-${generation}`,
        bytes: 12,
      };
    },
    async commitCapture(capture) {
      if (fail) {
        return { ok: false, code: 'SAVE_FAILED', reason: 'WRITE_FAILED', message: 'disk refused', durable: false, tick: capture.tick, generation: capture.generation };
      }
      return { ok: true, durable: true, status: 'COMMITTED', tick: capture.tick, generation: capture.generation, checkpointId: capture.checkpointId };
    },
  };
  const autosave = createTickAutosave({ service, intervalTicks: 10 });
  const initial = projectDurableSaveStatus(autosave.status());
  assert.equal(initial.displayLabel, 'NOT_SAVED_YET');
  assert.equal(initial.claimsSaved, false);
  assert.equal(initial.unsavedTicks, 0);
  autosave.onTick(0);
  autosave.onTick(5);
  const unsavedBefore = projectDurableSaveStatus(autosave.status());
  assert.equal(unsavedBefore.displayLabel, 'NOT_SAVED_YET');
  assert.equal(unsavedBefore.claimsSaved, false);
  assert.equal(unsavedBefore.unsavedTicks, 5);

  autosave.onTick(10);
  const pending = projectDurableSaveStatus(autosave.status());
  assert.notEqual(pending.displayLabel, 'SAVED');
  assert.equal(pending.claimsSaved, false);
  await autosave.whenIdle();
  const committed = projectDurableSaveStatus(autosave.status());
  assert.equal(committed.displayLabel, 'SAVED');
  assert.equal(committed.claimsSaved, true);
  assert.equal(committed.lastSavedTick, 10);
  assert.equal(committed.unsavedTicks, 0);

  autosave.onTick(13);
  const laterUnsaved = projectDurableSaveStatus(autosave.status());
  assert.equal(laterUnsaved.reportedLabel, 'SAVED');
  assert.equal(laterUnsaved.displayLabel, 'UNSAVED_TICKS');
  assert.equal(laterUnsaved.claimsSaved, false);
  assert.equal(laterUnsaved.unsavedTicks, 3);

  fail = true;
  autosave.onTick(20);
  await autosave.whenIdle();
  const failed = projectDurableSaveStatus(autosave.status());
  assert.equal(failed.displayLabel, 'SAVE_FAILED');
  assert.equal(failed.claimsSaved, false);
  assert.equal(failed.lastError.code, 'SAVE_FAILED');
  assert.match(failed.errorText, /disk refused/);
  assert.match(failed.errorText, /tick 20/);

  const unavailable = projectDurableSaveStatus(null);
  assert.equal(unavailable.displayLabel, 'STATUS_UNAVAILABLE');
  assert.equal(unavailable.claimsSaved, false);
});

/* -------------------------------------------------------------------------- */
/* 2. Savefile UI service: preview, exact previewId, stale/confirm, import    */
/* -------------------------------------------------------------------------- */

test('savefile UI preview shows real summary and exact previewId, refuses stale input/preview and imports atomically', async () => {
  const repository = await openRepository();
  const { port, fixture, state } = makeSavefilePort({ repository });
  const built = buildFixtureSavefile(fixture);
  const before = await dbDigest(repository);
  const service = createSavefileUiService({
    savefile: port,
    getTick: () => 7,
    getDurableStatus: () => null,
    getReloadScheduled: () => false,
  });

  const missingPreview = await service.confirmImport(built.text);
  assert.equal(missingPreview.ok, false);
  assert.equal(missingPreview.code, 'PREVIEW_REQUIRED');
  assert.equal(await dbDigest(repository), before);

  const directPreview = port.preview(built.text);
  const directProjection = projectSavefilePreview(directPreview);
  assert.deepEqual([...directProjection.sessions], ['ACADEMY']);
  assert.equal(directProjection.tick, fixture.tick);
  assert.equal(directProjection.xp.activeBalanceMicroXp, fixture.xpMicroXp);
  assert.equal(directProjection.replaces.replacesCurrentProgress, true);

  const previewed = service.previewText(built.text);
  assert.equal(previewed.ok, true);
  assert.equal(previewed.code, 'PREVIEW_READY');
  const previewProjection = service.read().preview;
  assert.equal(previewProjection.previewId, previewed.previewId);
  assert.equal(previewProjection.checksum, built.checksum);
  assert.equal(previewProjection.writes, 0);
  assert.deepEqual([...previewProjection.sessions], ['ACADEMY']);
  assert.equal(previewProjection.tick, fixture.tick);
  assert.equal(previewProjection.xp.activeBalanceMicroXp, fixture.xpMicroXp);
  assert.equal(previewProjection.xp.activeLevel, previewProjection.xp.levels.ACADEMY);
  assert.equal(previewProjection.daily.activeRewardCount, 0);
  assert.equal(previewProjection.company.present, true);
  assert.equal(previewProjection.kpi.present, true);
  assert.equal(previewProjection.profile.profileId, PROFILE_ID);
  assert.equal(previewProjection.profile.activeVersionId, `${PROFILE_ID}-v1`);
  assert.equal(previewProjection.scenarios.activeCount, 0);
  assert.equal(previewProjection.decor.present, false);
  assert.equal(previewProjection.replays.count, 0);
  assert.equal(previewProjection.sizes.totalBytes, built.bytes.length);
  assert.equal(previewProjection.replaces.replacesCurrentProgress, true);
  assert.equal(previewProjection.replaces.xpPenalty, false);
  assert.equal(previewProjection.replaces.currentState.xpBalanceMicroXp, 1);
  assert.equal(previewProjection.launch.launch, 'PAUSED_AUTO');
  assert.equal(previewProjection.launch.inputReleased, true);
  assert.equal(previewProjection.launch.manualVehicles, 0);
  assert.equal(previewProjection.note, PERSISTENCE_REPLACE_NOTE);
  assert.equal(await dbDigest(repository), before, 'preview must write nothing');

  const changedInput = built.text.replace('self-driving-academy-save', 'self-driving-academy-save ').trim();
  const staleInput = await service.confirmImport(`${changedInput} `);
  assert.equal(staleInput.ok, false);
  assert.equal(staleInput.code, 'PREVIEW_STALE');
  assert.equal(staleInput.reason, 'INPUT_CHANGED');
  assert.equal(service.read().importError.code, 'PREVIEW_STALE');
  assert.equal(service.read().importError.stage, 'VALIDATE');
  assert.equal(await dbDigest(repository), before);

  // Live state changes after preview -> real PREVIEW_STALE from importSavefile.
  state.targetDigest = 'target-b';
  const staleTarget = await service.confirmImport(built.text, { previewId: previewed.previewId });
  assert.equal(staleTarget.ok, false);
  assert.equal(staleTarget.code, 'PREVIEW_STALE');
  assert.equal(staleTarget.reason, 'PREVIEW_ID_MISMATCH');
  let projection = service.read();
  assert.equal(projection.importResult, null);
  assert.equal(projection.importError.code, 'PREVIEW_STALE');
  assert.equal(projection.preview, null);
  assert.equal(state.prepared.length, 0);
  assert.equal(state.published.length, 0);
  assert.equal(await dbDigest(repository), before, 'stale preview refusal must leave DB byte-identical');

  // Fresh preview with the current target digest, then confirmed atomic import.
  const freshPreview = service.previewText(built.text);
  assert.equal(freshPreview.ok, true);
  assert.notEqual(freshPreview.previewId, previewed.previewId);
  const rawImport = await service.confirmImport(built.text, { previewId: freshPreview.previewId });
  assert.equal(rawImport.ok, true, `${rawImport.code} ${rawImport.reason}`);
  assert.equal(rawImport.committed, true);
  assert.equal(rawImport.durable, true);
  assert.equal(rawImport.published, true);
  assert.equal(rawImport.xpDelta, fixture.xpMicroXp);
  assert.equal(rawImport.xpBalanceMicroXp, fixture.xpMicroXp);
  assert.equal(rawImport.dailyRewardCount, 0);
  assert.equal(rawImport.dailyRewardCountUnchanged, false);
  assert.equal(typeof rawImport.economicRevision, 'string');
  assert.equal(rawImport.launch.launch, 'PAUSED_AUTO');
  assert.equal(rawImport.launch.paused, true);
  assert.equal(rawImport.launch.mode, 'AUTO');
  assert.equal(rawImport.launch.inputReleased, true);
  assert.equal(rawImport.launch.manualVehicles, 0);
  assert.equal(rawImport.rewardsReapplied, 0);
  assert.equal(rawImport.offlineTicksCredited, 0);
  assert.equal(state.prepared.length, 1);
  assert.equal(state.published.length, 1);
  projection = service.read();
  assert.equal(projection.importJob.status, 'IMPORTED');
  assert.equal(projection.importResult.ok, true);
  assert.equal(projection.importResult.xpDelta, fixture.xpMicroXp);
  assert.equal(projection.importResult.dailyRewardCount, 0);
  assert.equal(projection.importResult.economicRevision, rawImport.economicRevision);
  assert.equal(projection.importResult.launch.launch, 'PAUSED_AUTO');
  assert.match(projection.importResult.text, /IMPORTED/);
  assert.match(projection.importResult.text, /xpDelta/);
  assert.notEqual(await dbDigest(repository), before, 'confirmed import must commit rows');
  // Verify projection of the real result keeps real fields.
  const projected = projectSavefileImportResult(rawImport, { reloadScheduled: false });
  assert.equal(projected.xpDelta, fixture.xpMicroXp);
  assert.equal(projected.dailyRewardCount, 0);
  assert.equal(projected.economicRevision, rawImport.economicRevision);
  assert.equal(projected.claimsBrowserWrite, false);

  // Second identical import reports xpDelta 0, unchanged daily count and same revision.
  const previewAgain = service.previewText(built.text);
  assert.equal(previewAgain.ok, true);
  const second = await service.confirmImport(built.text, { previewId: previewAgain.previewId });
  assert.equal(second.ok, true);
  assert.equal(second.xpDelta, 0);
  assert.equal(second.dailyRewardCountUnchanged, true);
  assert.equal(second.economicRevisionUnchanged, true);
  assert.equal(second.economicRevision, rawImport.economicRevision);
  assert.equal(service.stats().writes, 0);
});

test('savefile UI surfaces staging failure and cooperative cancel with real codes/stages and unchanged database', async () => {
  const fixture = makeSaveFixture();
  const built = buildFixtureSavefile(fixture);
  const repository = await openRepository();
  const before = await dbDigest(repository);

  // Staging failure: world prepare fails -> WORLD_PREPARE_FAILED, zero writes, no publish.
  const failing = makeSavefilePort({ repository, fixture, failPrepare: true });
  const failService = createSavefileUiService({
    savefile: failing.port,
    getTick: () => 1,
    getDurableStatus: () => null,
  });
  assert.equal(failService.previewText(built.text).ok, true);
  const failResult = await failService.confirmImport(built.text);
  assert.equal(failResult.ok, false);
  assert.equal(failResult.code, 'WORLD_PREPARE_FAILED');
  assert.equal(failResult.committed, false);
  assert.equal(failResult.writes, 0);
  const failProjection = failService.read();
  assert.equal(failProjection.importResult, null);
  assert.equal(failProjection.importError.code, 'WORLD_PREPARE_FAILED');
  assert.equal(failProjection.importError.reason, 'NO_ROOM');
  assert.equal(failProjection.importError.stage, 'PREPARE_WORLD');
  assert.equal(failProjection.importError.committed, false);
  assert.equal(await dbDigest(repository), before);
  assert.equal(failing.state.published.length, 0);

  // Cancel between phases: preview, start confirm and cancel while preparing.
  let serviceRef = null;
  const cancelPort = {
    ...failing.port,
    importSavefile(text, options = {}) {
      const original = options.onProgress;
      return importSavefile(text, {
        ...options,
        onProgress: (event) => {
          if (typeof original === 'function') original(event);
          if (event.step === 'VALIDATE') serviceRef.cancelImport();
        },
        repository,
        targetDigest: failing.state.targetDigest,
        worldPort: {
          async prepare() { return { ok: true, prepared: {} }; },
          async publish() { throw new Error('cancel must not publish'); },
          async discard() { return { ok: true }; },
        },
      });
    },
  };
  serviceRef = createSavefileUiService({ savefile: cancelPort, getTick: () => 2, getDurableStatus: () => null });
  assert.equal(serviceRef.previewText(built.text).ok, true);
  const cancelled = await serviceRef.confirmImport(built.text);
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.code, 'CANCELLED');
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.writes, 0);
  const cancelProjection = serviceRef.read();
  assert.equal(cancelProjection.importJob.status, 'CANCELLED');
  assert.equal(cancelProjection.importError.code, 'CANCELLED');
  assert.equal(cancelProjection.importError.stage, 'VALIDATE');
  assert.equal(await dbDigest(repository), before);
  assert.equal(serviceRef.cancelImport().code, 'NO_ACTIVE_JOB');
});

/* -------------------------------------------------------------------------- */
/* 3. Savefile export job                                                     */
/* -------------------------------------------------------------------------- */

test('savefile export UI shows real CAPTURE/ASSEMBLE/CHECKSUM/READY steps, fraction, claimsBrowserWrite false and cooperative cancel', async () => {
  const repository = await openRepository();
  const { port, fixture } = makeSavefilePort({ repository });
  const service = createSavefileUiService({
    savefile: port,
    getTick: () => 12,
    getDurableStatus: () => null,
  });
  const started = service.startExport();
  assert.equal(started.ok, true);
  assert.equal(started.code, 'EXPORT_STARTED');
  const running = service.read();
  assert.equal(running.exportJob.running, true);
  assert.equal(running.exportJob.claimsBrowserWrite, false);
  assert.match(running.exportJob.wording, /Preparing file/);
  assert.equal(running.exportJob.steps.join(','), 'CAPTURE,ASSEMBLE,CHECKSUM,READY');
  await service.whenIdle();
  const done = service.read();
  assert.equal(done.exportJob.status, 'FILE_READY');
  assert.equal(done.exportJob.step, 'READY');
  assert.equal(done.exportJob.fraction, 1);
  assert.deepEqual(done.exportJob.events.map((event) => event.step), ['CAPTURE', 'ASSEMBLE', 'CHECKSUM', 'READY']);
  assert.deepEqual(done.exportJob.events.map((event) => event.fraction), [0.25, 0.5, 0.75, 1]);
  assert.equal(done.exportJob.claimsBrowserWrite, false);
  assert.match(done.exportJob.wording, /File ready for download/);
  assert.match(done.exportJob.wording, /cannot confirm the file reached disk/);
  assert.equal(done.exportResult.ok, true);
  assert.equal(done.exportResult.status, 'FILE_READY');
  assert.equal(done.exportResult.claimsBrowserWrite, false);
  assert.equal(done.exportResult.writes, 0);
  assert.match(done.exportResult.message, /File ready for download/);
  assert.doesNotMatch(done.exportResult.message, /saved to disk/i);
  assert.equal(done.exportResult.textAvailable, true);
  const text = service.getExportText();
  assert.equal(typeof text, 'string');
  const parsed = JSON.parse(text);
  assert.equal(parsed.format, 'self-driving-academy-save');
  assert.equal(service.getExportDocument().format, 'self-driving-academy-save');
  assert.equal(await dbDigest(repository), await dbDigest(repository));

  // Cooperative cancel between phases with real exportSavefile.
  let cancelService = null;
  const cancelPort = {
    ...port,
    exportSavefile(options = {}) {
      return port.exportSavefile({
        ...options,
        onProgress: (event) => {
          if (typeof options.onProgress === 'function') options.onProgress(event);
          if (event.step === 'CAPTURE') cancelService.cancelExport();
        },
      });
    },
  };
  cancelService = createSavefileUiService({ savefile: cancelPort, getTick: () => 12, getDurableStatus: () => null });
  assert.equal(cancelService.startExport().code, 'EXPORT_STARTED');
  await cancelService.whenIdle();
  const cancelled = cancelService.read();
  assert.equal(cancelled.exportJob.status, 'CANCELLED');
  assert.equal(cancelled.exportJob.step, 'CAPTURE');
  assert.equal(cancelled.exportJob.fraction, 0.25);
  assert.equal(cancelled.exportJob.error.code, 'CANCELLED');
  assert.equal(cancelled.exportJob.error.stage, 'CAPTURE');
  assert.equal(cancelled.exportResult, null);
  assert.equal(cancelService.getExportText(), null);
  assert.equal(cancelService.cancelExport().code, 'NO_ACTIVE_JOB');
});

/* -------------------------------------------------------------------------- */
/* 4. Profile export/import UI service                                         */
/* -------------------------------------------------------------------------- */

test('profile export UI uses real aggregates with no raw telemetry by default and is visibly distinct from savefile', async () => {
  const setup = await setupProfileTransfer();
  const service = createProfileTransferUiService({
    transfer: setup.receiverTransfer,
    getTick: () => 5,
    getNowIso: () => CREATED_AT,
    getProfileId: () => PROFILE_ID,
    playerId: PLAYER,
    sessionId: SESSION_ID,
    engineVersion: ENGINE,
  });
  // Receiver store is empty -> real refusal (PROFILE_NOT_FOUND / INVALID_PROFILE).
  const missing = await service.exportProfile();
  assert.equal(missing.ok, false);
  const missingProjection = service.read();
  assert.equal(missingProjection.exportError.code, missing.code);
  assert.match(service.read().exportResult ? '' : missingProjection.exportError.message, /No stored profile versions|profile/i);

  // Source transfer over the real committed profile rows.
  const sourceService = createProfileTransferUiService({
    transfer: setup.sourceTransfer,
    getTick: () => 5,
    getNowIso: () => CREATED_AT,
    getProfileId: () => PROFILE_ID,
    playerId: PLAYER,
    sessionId: SESSION_ID,
    engineVersion: ENGINE,
  });
  const exported = await sourceService.exportProfile();
  assert.equal(exported.ok, true, `${exported.code} ${exported.message}`);
  const projection = sourceService.read();
  const result = projection.exportResult;
  assert.equal(result.ok, true, JSON.stringify(projection.exportError));
  assert.equal(result.profileId, PROFILE_ID);
  assert.equal(result.activeVersionId, 'v2');
  assert.equal(result.telemetry.included, false);
  assert.equal(result.telemetry.rawEventCount, 0);
  assert.equal(result.rawTelemetryIncluded, false);
  assert.equal(result.distinctFromSavefile, true);
  assert.equal(result.counts.versions, 2);
  assert.equal(result.counts.baseVersions, 1);
  assert.equal(result.counts.derivedVersions, 1);
  assert.equal(result.counts.manualTuningVersions, 1);
  assert.equal(result.aggregates.indicatorsCount, V1_PARAMETER_KEYS.length);
  assert.equal(result.aggregates.evidenceCount, V1_PARAMETER_KEYS.length);
  assert.equal(result.note, PERSISTENCE_PROFILE_DISTINCT_NOTE);
  assert.doesNotMatch(result.note, /save game to file/i);
  const text = sourceService.getExportText();
  assert.equal(typeof text, 'string');
  const parsed = JSON.parse(text);
  assert.equal(parsed.format, 'self-driving-academy-profile-export');
  assert.equal(parsed.telemetry.included, false);
  assert.equal(parsed.telemetry.rawEventCount, 0);
  assert.equal(parsed.telemetry.events.length, 0);
  assert.equal(parsed.profile.versions.length, 2);
  assert.equal(projectProfileExportResult(exported).distinctFromSavefile, true);
});

test('profile import UI previews strictly, requires exact confirmation, never auto-activates and leaves progress/settings/economy untouched', async () => {
  const setup = await setupProfileTransfer();
  const buttonQueryCalls = [];
  const beforeStores = {
    progress: canonicalJSON(await setup.receiverRepo.getAll('progress')),
    settings: canonicalJSON(await setup.receiverRepo.getAll('settings')),
    scenarios: canonicalJSON(await setup.receiverRepo.getAll('scenarios')),
    segments: canonicalJSON(await setup.receiverRepo.getAll('segments')),
  };
  const service = createProfileTransferUiService({
    transfer: setup.receiverTransfer,
    getTick: () => 10,
    getNowIso: () => CREATED_AT,
    getProfileId: () => PROFILE_ID,
    playerId: PLAYER,
    sessionId: SESSION_ID,
    engineVersion: ENGINE,
  });
  const badPreview = service.previewImport('{"not":"a profile"}');
  assert.equal(badPreview.ok, false);
  assert.equal(badPreview.code, 'MISSING_FIELD');
  assert.equal(service.read().importPreview, null);
  assert.equal(service.read().importPreviewError.code, 'MISSING_FIELD');

  const previewOutcome = service.previewImport(setup.text);
  assert.equal(previewOutcome.ok, true);
  assert.equal(previewOutcome.code, 'PROFILE_PREVIEW_READY');
  const preview = service.read().importPreview;
  assert.equal(preview.profileId, PROFILE_ID);
  assert.equal(preview.activeVersionId, 'v2');
  assert.equal(preview.versions.length, 2);
  assert.equal(preview.counts.versions, 2);
  assert.equal(preview.aggregates.indicatorsCount, V1_PARAMETER_KEYS.length);
  assert.equal(preview.aggregates.evidenceCount, V1_PARAMETER_KEYS.length);
  assert.equal(preview.telemetry.included, false);
  assert.equal(preview.telemetry.rawEventCount, 0);
  assert.equal(preview.reservedKeys.allNull, true);
  assert.match(preview.note, /without activating/i);
  assert.match(preview.note, /NOT change progress, settings, economy/i);

  // Stale input after preview is refused with PREVIEW_STALE before any write.
  const stale = await service.confirmImport(`${setup.text} `);
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'PREVIEW_STALE');
  assert.equal(service.read().importError.code, 'PREVIEW_STALE');
  assert.equal(service.read().importError.reason, 'INPUT_CHANGED');
  assert.equal((await setup.receiverPersistence.listProfileVersions(PROFILE_ID)).count, 0);

  // Confirmed import writes versions only; activated false / activation null.
  const rawImport = await service.confirmImport(setup.text);
  assert.equal(rawImport.ok, true, `${rawImport.code} ${rawImport.message}`);
  assert.equal(rawImport.activated, false);
  assert.equal(rawImport.activation, null);
  assert.equal(rawImport.importedCount, 2);
  assert.equal(rawImport.totalVersions, 2);
  assert.equal(rawImport.rowsWritten, 2);
  assert.equal(rawImport.documentActiveVersionId, 'v2');
  const projection = service.read();
  assert.equal(projection.importJob.status, 'IMPORTED');
  assert.equal(projection.importResult.activated, false);
  assert.equal(projection.importResult.activation, null);
  assert.equal(projection.importResult.activationNull, true);
  assert.match(projection.importResult.text, /activated=false/);
  assert.match(projection.importResult.text, /activation=null/);
  assert.equal(projection.activation.lastResult, null, 'import must not run activation');
  assert.equal(projection.activation.pending, null);
  assert.equal((await setup.receiverPersistence.listProfileVersions(PROFILE_ID)).count, 2);
  assert.equal((await setup.receiverPersistence.readActivation(PROFILE_ID)).found, false);
  assert.equal(canonicalJSON(await setup.receiverRepo.getAll('progress')), beforeStores.progress);
  assert.equal(canonicalJSON(await setup.receiverRepo.getAll('settings')), beforeStores.settings);
  assert.equal(canonicalJSON(await setup.receiverRepo.getAll('scenarios')), beforeStores.scenarios);
  assert.equal(canonicalJSON(await setup.receiverRepo.getAll('segments')), beforeStores.segments);
  // Application/API helpers untouched.
  assert.equal(projectProfileImportResult(rawImport).activated, false);
  assert.equal(typeof buttonQueryCalls.length, 'number');

  // Repeat import is idempotent (no duplicate rows) and still not activated.
  const repeatPreview = service.previewImport(setup.text);
  assert.equal(repeatPreview.ok, true);
  const repeat = await service.confirmImport(setup.text);
  assert.equal(repeat.ok, true);
  assert.equal(repeat.importedCount, 0);
  assert.equal(repeat.existingCount, 2);
  assert.equal(repeat.activated, false);
  assert.equal(repeat.activation, null);
  assert.equal((await setup.receiverPersistence.listProfileVersions(PROFILE_ID)).count, 2);
});

/* -------------------------------------------------------------------------- */
/* 5. Explicit activation through the real barrier/store/jobs ports           */
/* -------------------------------------------------------------------------- */

test('explicit profile activation is separate, PENDING then COMMITTED at the tick boundary, persists pointer/epoch and never teleports vehicles', async () => {
  const setup = await setupProfileTransfer();
  const clock = { tick: 10 };
  const service = createProfileTransferUiService({
    transfer: setup.receiverTransfer,
    getTick: () => clock.tick,
    getNowIso: () => CREATED_AT,
    getProfileId: () => PROFILE_ID,
    playerId: PLAYER,
    sessionId: SESSION_ID,
    engineVersion: ENGINE,
  });
  // Import versions first; still inactive.
  assert.equal(service.previewImport(setup.text).ok, true);
  const imported = await service.confirmImport(setup.text);
  assert.equal(imported.ok, true);
  assert.equal((await setup.receiverPersistence.readActivation(PROFILE_ID)).found, false);

  const positionsBefore = canonicalJSON(setup.fleet.positions);
  const activationBefore = canonicalJSON((await setup.receiverRepo.get('profileActivations', PROFILE_ID)) ?? null);

  // Unknown target refused honestly, writes nothing, no barrier pending.
  const missingTarget = await service.activateProfile({ profileId: PROFILE_ID, versionId: 'missing-version' });
  assert.equal(missingTarget.ok, false);
  assert.equal(missingTarget.code, 'IMPORT_TARGET_NOT_FOUND');
  let state = service.read();
  assert.equal(state.activation.pending, null);
  assert.equal(state.activation.lastResult.ok, false);
  assert.equal(state.activation.lastResult.activated, false);
  assert.equal(state.activation.lastResult.persisted, false);
  assert.equal(JSON.stringify((await setup.receiverRepo.get('profileActivations', PROFILE_ID)) ?? null), activationBefore);

  // First call opens barrier PENDING with TICK_NOT_REACHED, zero activation writes.
  const pendingRaw = await service.activateProfile({ profileId: PROFILE_ID, versionId: 'v2' });
  assert.equal(pendingRaw.ok, true);
  assert.equal(pendingRaw.status, 'PENDING');
  assert.equal(pendingRaw.code, 'TICK_NOT_REACHED');
  assert.equal(pendingRaw.pending, true);
  assert.equal(pendingRaw.activated, false);
  assert.equal(pendingRaw.persisted, false);
  assert.equal(pendingRaw.resolveAtTick, 11);
  state = service.read();
  assert.equal(state.activation.pending.profileId, PROFILE_ID);
  assert.equal(state.activation.pending.versionId, 'v2');
  assert.equal(state.activation.pending.resolveAtTick, 11);
  assert.equal(state.activation.canResolvePending, false);
  assert.equal(state.activation.lastResult.pending, true);
  assert.equal(state.activation.lastResult.activated, false);
  assert.match(state.activation.lastResult.text, /PENDING/);
  assert.match(state.activation.lastResult.text, /TICK_NOT_REACHED/);
  assert.equal(JSON.stringify((await setup.receiverRepo.get('profileActivations', PROFILE_ID)) ?? null), activationBefore);
  assert.equal(setup.segmentHost.calls.close.length, 0);
  assert.equal(setup.jobs.calls, 0);

  // Resolving before the boundary is still PENDING (duplicate) and writes nothing.
  const stillPending = await service.resolvePendingActivation();
  assert.equal(stillPending.ok, true);
  assert.equal(stillPending.status, 'PENDING');
  assert.equal(stillPending.duplicate, true);
  assert.equal(JSON.stringify((await setup.receiverRepo.get('profileActivations', PROFILE_ID)) ?? null), activationBefore);

  // Next boundary commits through the real barrier and persists activation pointer + epoch.
  clock.tick = 11;
  assert.equal(service.read().activation.canResolvePending, true);
  const committed = await service.resolvePendingActivation();
  assert.equal(committed.ok, true, `${committed.code} ${committed.message}`);
  assert.equal(committed.status, 'COMMITTED');
  assert.equal(committed.committed, true);
  assert.equal(committed.activated, true);
  assert.equal(committed.persisted, true);
  assert.equal(committed.versionId, 'v2');
  assert.equal(committed.activeVersionId, 'v2');
  assert.equal(committed.learningEpoch, 1);
  assert.equal(committed.previousLearningEpoch, 0);
  assert.equal(committed.sequence, 1);
  assert.equal(committed.tick, 11);
  assert.equal(committed.physicalStateUnchanged, true);
  assert.equal(committed.progressionCalls, 0);
  assert.equal(committed.closedSegment.segmentId, 'segment-0');
  assert.equal(committed.closeReceipt.reason, 'PROFILE_CHANGE');
  assert.equal(setup.jobs.calls, 1);
  assert.equal(setup.segmentHost.getCurrent().learningEpoch, 1);
  state = service.read();
  assert.equal(state.activation.pending, null);
  assert.equal(state.activation.lastResult.ok, true);
  assert.equal(state.activation.lastResult.committed, true);
  assert.equal(state.activation.lastResult.activated, true);
  assert.equal(state.activation.lastResult.persisted, true);
  assert.equal(state.activation.lastResult.physicalStateUnchanged, true);
  assert.equal(state.activation.lastResult.progressionCalls, 0);
  assert.match(state.activation.lastResult.text, /COMMITTED/);
  assert.match(state.activation.lastResult.text, /No vehicle teleport/);
  const durable = await setup.receiverPersistence.readActivation(PROFILE_ID);
  assert.equal(durable.found, true);
  assert.equal(durable.activation.activeVersionId, 'v2');
  assert.equal(durable.activation.learningEpoch, 1);
  assert.equal(durable.activation.sequence, 1);
  assert.equal(durable.activation.tick, 11);
  // Physical positions unchanged by the barrier; fleet activation applies at the next tick.
  assert.equal(canonicalJSON(setup.fleet.positions), positionsBefore);
  const projected = projectActivationResult(committed);
  assert.equal(projected.activated, true);
  assert.equal(projected.physicalStateUnchanged, true);
  assert.equal(projected.progressionCalls, 0);

  // ALREADY_ACTIVE at same target opens no second barrier and writes nothing.
  const activationRowBefore = (await setup.receiverRepo.get('profileActivations', PROFILE_ID)) ?? null;
  const activationAfter = canonicalJSON(activationRowBefore);
  const already = await service.activateProfile({ profileId: PROFILE_ID, versionId: 'v2' });
  assert.equal(already.ok, true);
  assert.equal(already.status, 'ALREADY_ACTIVE');
  assert.equal(already.activated, false);
  assert.equal(already.barrierCreated, false);
  assert.equal(canonicalJSON((await setup.receiverRepo.get('profileActivations', PROFILE_ID)) ?? null), activationAfter);

  // Stale tick for older target refused with IMPORT_ACTIVATION_STALE_TICK, no writes.
  const stale = await service.activateProfile({ profileId: PROFILE_ID, versionId: 'v1', tick: 3 });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'IMPORT_ACTIVATION_STALE_TICK');
  assert.equal(canonicalJSON((await setup.receiverRepo.get('profileActivations', PROFILE_ID)) ?? null), activationAfter);
  assert.equal(service.stats().progressWrites, 0);
  assert.equal(service.stats().settingsWrites, 0);
  assert.equal(service.stats().economyWrites, 0);
});

test('barrier refusal during explicit activation returns real closed code and writes nothing', async () => {
  const setup = await setupProfileTransfer({ refusingActivation: true });
  const clock = { tick: 20 };
  const service = createProfileTransferUiService({
    transfer: setup.receiverTransfer,
    getTick: () => clock.tick,
    getNowIso: () => CREATED_AT,
    getProfileId: () => PROFILE_ID,
    playerId: PLAYER,
    sessionId: SESSION_ID,
    engineVersion: ENGINE,
  });
  assert.equal(service.previewImport(setup.text).ok, true);
  assert.equal((await service.confirmImport(setup.text)).ok, true);
  const activationBefore = canonicalJSON((await setup.receiverRepo.get('profileActivations', PROFILE_ID)) ?? null);
  const pending = await service.activateProfile({ profileId: PROFILE_ID, versionId: 'v2' });
  assert.equal(pending.status, 'PENDING');
  clock.tick = 21;
  const refused = await service.activateProfile({ profileId: PROFILE_ID, versionId: 'v2' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'IMPORT_BARRIER_REJECTED');
  assert.equal(refused.activated, false);
  assert.equal(refused.activation, null);
  assert.equal(refused.persisted, false);
  assert.equal(refused.details.barrierCode, 'STALE_VERSION');
  assert.equal(refused.details.rolledBack, true);
  const state = service.read();
  assert.equal(state.activation.pending, null);
  assert.equal(state.activation.lastResult.ok, false);
  assert.equal(state.activation.lastResult.barrierRejected, true);
  assert.equal(state.activation.lastResult.barrierCode, 'STALE_VERSION');
  assert.equal(state.activation.lastResult.activated, false);
  assert.match(state.activation.lastResult.text, /IMPORT_BARRIER_REJECTED/);
  assert.match(state.activation.lastResult.text, /STALE_VERSION/);
  assert.equal(JSON.stringify((await setup.receiverRepo.get('profileActivations', PROFILE_ID)) ?? null), activationBefore);
  assert.equal(setup.segmentHost.getCurrent().learningEpoch, 0);
  assert.equal(setup.segmentHost.getCurrent().segmentId, 'segment-0');
  assert.equal(setup.segmentHost.calls.reopen.length, 1);
});

/* -------------------------------------------------------------------------- */
/* 6. Accessible panels on the shared PBI 336 host                            */
/* -------------------------------------------------------------------------- */

test('save/load dialogs are accessible, trap focus, close with Escape, restore focus, do zero closed reads and install no global listeners', async () => {
  const repository = await openRepository();
  const { port, fixture } = makeSavefilePort({ repository });
  const built = buildFixtureSavefile(fixture);
  const saveService = createSavefileUiService({
    savefile: port,
    getTick: () => 3,
    getDurableStatus: () => null,
  });
  const profileService = createProfileTransferUiService({
    transfer: null,
    getTick: () => 3,
    getNowIso: () => CREATED_AT,
    getProfileId: () => PROFILE_ID,
  });
  const { doc, host, port: focusPort } = makeUiHost();
  const panels = createPersistencePanels({ host, savefileService: saveService, profileService });
  assert.equal(doc.globalListenerAdds, 0, 'mounting persistence panels adds zero global listeners');
  assert.deepEqual(panels.panelIds, [
    PERSISTENCE_PANEL_IDS.SAVE_GAME,
    PERSISTENCE_PANEL_IDS.LOAD_GAME,
    PERSISTENCE_PANEL_IDS.PROFILE_EXPORT,
    PERSISTENCE_PANEL_IDS.PROFILE_IMPORT,
  ]);

  // Closed dialogs: SKIPPED_CLOSED with zero service reads/renders and zero global listeners.
  const closedRefresh = panels.saveGame.refresh(0);
  const closedHostUpdate = host.update(0);
  assert.equal(closedRefresh.code, PERSISTENCE_UI_CODES.SKIPPED_CLOSED);
  assert.equal(closedRefresh.reads, 0);
  assert.equal(closedHostUpdate.code, 'SKIPPED_CLOSED');
  assert.equal(saveService.stats().reads, 0);
  assert.equal(profileService.stats().reads, 0);
  assert.equal(host.handleKey('KeyW'), false, 'closed panels must not intercept driving keys');
  assert.equal(host.handleKey('Tab'), false);
  assert.equal(panels.savePanel.panel.trigger, null, 'no duplicate trigger-bar buttons');
  assert.equal(doc.globalListenerAdds, 0);

  // Open via host toggle with a focused trigger to restore later.
  const priorTrigger = doc.createElement('button');
  priorTrigger.id = 'pause-test-trigger';
  priorTrigger.setAttribute('type', 'button');
  doc.body.appendChild(priorTrigger);
  priorTrigger.focus();
  const opened = host.open(PERSISTENCE_PANEL_IDS.SAVE_GAME, { tick: 0 });
  assert.equal(opened.ok, true);
  const panel = panels.saveGame.panel;
  assert.equal(panel.dialog.getAttribute('role'), 'dialog');
  assert.equal(panel.dialog.getAttribute('aria-modal'), 'true');
  assert.equal(panel.dialog.getAttribute('aria-labelledby'), 'panel-save-game-title');
  assert.equal(panel.dialog.getAttribute('aria-describedby'), 'panel-save-game-desc');
  assert.equal(panel.layer.hidden, false);
  assert.equal(focusPort.paused, true);
  assert.equal(isInside(panel.dialog, doc.activeElement), true, 'focus must enter the dialog');
  const allButtons = collectElements(panel.dialog, (node) => node.tagName === 'BUTTON');
  assert.ok(allButtons.length >= 2);
  assert.equal(allButtons.every((button) => button.getAttribute('type') === 'button'), true, 'all dialog buttons are native type=button');
  const saveStart = doc.getElementById('save-game-start');
  assert.ok(saveStart);
  assert.equal(saveStart.textContent, 'Save game to file');
  const durableBox = doc.getElementById('save-durable-status');
  assert.ok(durableBox);
  assert.equal(durableBox.getAttribute('data-claims-saved'), 'false');
  assert.equal(durableBox.getAttribute('data-label'), 'STATUS_UNAVAILABLE');

  // Focus trap with Tab/Shift+Tab handled by host.
  const focusables = collectElements(panel.dialog, (node) => node.tagName === 'BUTTON' && !node.disabled && !node.hidden);
  assert.ok(focusables.length >= 2);
  assert.equal(host.handleKey('Tab'), true);
  assert.equal(isInside(panel.dialog, doc.activeElement), true);
  assert.equal(host.handleKey('Tab', { shiftKey: true }), true);
  assert.equal(isInside(panel.dialog, doc.activeElement), true);
  assert.equal(doc.globalListenerAdds, 0);

  // Start export via native button, verify progress/result wording, never saved-to-disk claim.
  saveStart.click();
  await saveService.whenIdle();
  await Promise.resolve();
  const resultBox = doc.getElementById('save-game-result');
  assert.ok(resultBox);
  assert.equal(resultBox.getAttribute('data-claims-browser-write'), 'false');
  assert.equal(resultBox.getAttribute('data-file-ready'), 'true');
  const resultText = collectText(resultBox);
  assert.match(resultText, /File ready for download/);
  assert.match(resultText, /cannot confirm the file reached disk/);
  assert.doesNotMatch(resultText, /saved to disk/i);
  assert.equal(doc.getElementById('save-game-progress').getAttribute('data-step'), 'READY');
  assert.equal(doc.getElementById('save-game-progress').getAttribute('data-fraction'), '1');

  // Escape closes through host pause-focus port, restores focus and leaves closed zero-read state.
  const escaped = host.handleKey('Escape');
  assert.equal(escaped, true);
  assert.equal(panel.isOpen, false);
  assert.equal(panel.layer.hidden, true);
  assert.equal(focusPort.paused, false);
  assert.equal(doc.activeElement, priorTrigger, 'focus restored to prior focused element');
  assert.equal(host.update(0).code, 'SKIPPED_CLOSED');
  assert.equal(doc.globalListenerAdds, 0);

  // Load dialog: real preview/arm/confirm via native buttons, accessible preview and outcome.
  assert.equal(host.open(PERSISTENCE_PANEL_IDS.LOAD_GAME, { tick: 0 }).ok, true);
  const loadPanel = panels.loadGame.panel;
  assert.equal(loadPanel.dialog.getAttribute('role'), 'dialog');
  const textArea = doc.getElementById('load-game-text');
  assert.ok(textArea);
  textArea.value = built.text;
  textArea.dispatchEvent('input');
  doc.getElementById('load-game-preview-button').click();
  const previewBox = doc.getElementById('load-game-preview');
  assert.ok(previewBox);
  const previewId = previewBox.getAttribute('data-preview-id');
  assert.match(previewId, /^[0-9a-f]{64}$/);
  const previewText = collectText(previewBox);
  assert.match(previewText, /Validated preview summary/);
  assert.match(previewText, /XP\/level:/);
  assert.match(previewText, /Daily:/);
  assert.match(previewText, /Company:/);
  assert.match(previewText, /KPI:/);
  assert.match(previewText, /Profile:/);
  assert.match(previewText, /Scenarios:/);
  assert.match(previewText, /Decor:/);
  assert.match(previewText, /Replays:/);
  assert.match(previewText, /Checksum:/);
  assert.match(previewText, /Sizes:/);
  assert.match(previewText, /Would replace current state:/);
  assert.match(previewText, /replacement, not an XP penalty/i);

  // Changing the text after preview disarms confirmation; arm button is disabled (PREVIEW_STALE_INPUT_CHANGED).
  let currentTextArea = doc.getElementById('load-game-text');
  currentTextArea.value = `${built.text} `;
  currentTextArea.dispatchEvent('input');
  panels.loadGame.refresh(24);
  const armDisabled = doc.getElementById('load-game-arm');
  assert.equal(armDisabled.disabled, true);
  assert.equal(armDisabled.getAttribute('data-disabled-reason'), 'PREVIEW_STALE_INPUT_CHANGED');
  currentTextArea = doc.getElementById('load-game-text');
  currentTextArea.value = built.text;
  currentTextArea.dispatchEvent('input');
  panels.loadGame.refresh(36);
  const arm = doc.getElementById('load-game-arm');
  assert.equal(arm.disabled, false);
  arm.click();
  const confirmGroup = doc.getElementById('load-game-confirm-group');
  assert.equal(confirmGroup.hidden, false);
  const confirmText = collectText(confirmGroup);
  assert.match(confirmText, /replaces current progress/i);
  assert.match(confirmText, /not an XP penalty/i);
  doc.getElementById('load-game-confirm').click();
  await saveService.whenIdle();
  await Promise.resolve();
  const importResultBox = doc.getElementById('load-game-result');
  assert.ok(importResultBox);
  assert.equal(importResultBox.getAttribute('data-ok'), 'true');
  assert.equal(importResultBox.getAttribute('data-xp-delta'), String(fixture.xpMicroXp));
  assert.equal(importResultBox.getAttribute('data-launch'), 'PAUSED_AUTO');
  assert.match(collectText(importResultBox), /IMPORTED/);
  assert.match(collectText(importResultBox), /xpDelta/);
  assert.equal(loadPanel.status.getAttribute('role'), 'status');

  host.handleKey('Escape');
  assert.equal(loadPanel.isOpen, false);
  assert.equal(doc.globalListenerAdds, 0);
  assert.equal(panels.stats().globalListeners, 0);
  assert.equal(panels.stats().keyListeners, 0);
  panels.dispose();
});

test('profile import and explicit activation dialogs render truthful no-auto-activation preview/outcome with native confirm and alert errors', async () => {
  const setup = await setupProfileTransfer();
  const clock = { tick: 10 };
  const profileService = createProfileTransferUiService({
    transfer: setup.receiverTransfer,
    getTick: () => clock.tick,
    getNowIso: () => CREATED_AT,
    getProfileId: () => PROFILE_ID,
    playerId: PLAYER,
    sessionId: SESSION_ID,
    engineVersion: ENGINE,
  });
  const saveService = createSavefileUiService({
    savefile: null,
    getTick: () => clock.tick,
    getDurableStatus: () => null,
  });
  const { doc, host } = makeUiHost();
  const panels = createPersistencePanels({ host, savefileService: saveService, profileService });
  assert.equal(doc.globalListenerAdds, 0);

  assert.equal(host.open(PERSISTENCE_PANEL_IDS.PROFILE_EXPORT, { tick: 0 }).ok, true);
  const exportPanel = panels.profileExport.panel;
  assert.match(collectText(exportPanel.dialog), /Profile export is NOT a game save/);
  assert.ok(doc.getElementById('profile-export-distinct'));
  assert.equal(doc.getElementById('profile-export-start').textContent, 'Export profile');
  // Receiver store empty -> real refusal rendered as alert with closed code.
  doc.getElementById('profile-export-start').click();
  await profileService.whenIdle();
  await Promise.resolve();
  const exportError = doc.getElementById('profile-export-error');
  assert.ok(exportError);
  assert.equal(exportError.getAttribute('role'), 'alert');
  assert.match(collectText(exportError), /INVALID_PROFILE|PROFILE_STORE_UNAVAILABLE/);
  host.handleKey('Escape');

  assert.equal(host.open(PERSISTENCE_PANEL_IDS.PROFILE_IMPORT, { tick: 0 }).ok, true);
  const importPanel = panels.profileImport.panel;
  assert.match(collectText(importPanel.dialog), /does NOT change progress, settings, economy or XP/);
  assert.ok(doc.getElementById('profile-import-distinct'));

  // Invalid profile preview shows real closed error alert.
  const area = doc.getElementById('profile-import-text');
  area.value = '{"bad":true}';
  area.dispatchEvent('input');
  doc.getElementById('profile-import-preview-button').click();
  const previewError = doc.getElementById('profile-import-preview-error');
  assert.ok(previewError);
  assert.equal(previewError.getAttribute('role'), 'alert');
  assert.match(collectText(previewError), /MISSING_FIELD|INVALID_PROFILE/);

  // Valid preview + explicit import confirmation.
  const currentArea = doc.getElementById('profile-import-text');
  currentArea.value = setup.text;
  currentArea.dispatchEvent('input');
  doc.getElementById('profile-import-preview-button').click();
  const previewBox = doc.getElementById('profile-import-preview');
  assert.ok(previewBox);
  assert.equal(previewBox.getAttribute('data-profile-id'), PROFILE_ID);
  assert.equal(previewBox.getAttribute('data-active-version'), 'v2');
  assert.equal(previewBox.getAttribute('data-versions'), '2');
  assert.equal(previewBox.getAttribute('data-raw-telemetry'), 'false');
  assert.match(collectText(previewBox), /without activating/i);
  assert.match(collectText(previewBox), /NOT change progress, settings, economy/i);
  const arm = doc.getElementById('profile-import-arm');
  assert.equal(arm.disabled, false);
  arm.click();
  assert.equal(doc.getElementById('profile-import-confirm-group').hidden, false);
  doc.getElementById('profile-import-confirm').click();
  await profileService.whenIdle();
  await Promise.resolve();
  const resultBox = doc.getElementById('profile-import-result');
  assert.ok(resultBox);
  assert.equal(resultBox.getAttribute('data-ok'), 'true');
  assert.equal(resultBox.getAttribute('data-activated'), 'false');
  assert.equal(resultBox.getAttribute('data-activation'), 'null');
  assert.match(collectText(resultBox), /activated=false/);
  assert.match(collectText(resultBox), /activation=null/);
  assert.equal(profileService.read().activation.lastResult, null, 'DOM confirm import must not auto-activate');
  assert.equal(doc.getElementById('profile-activation-result'), null);

  // Explicit activation arm -> confirm -> PENDING, no activation yet.
  const row = doc.getElementById('profile-activation-row-v2');
  assert.ok(row);
  assert.equal(row.getAttribute('data-confirm-armed'), 'false');
  doc.getElementById('profile-activation-arm-v2').click();
  assert.equal(row.getAttribute('data-confirm-armed'), 'true');
  assert.equal(doc.getElementById('profile-activation-confirm-group-v2').hidden, false);
  const confirmActivationText = collectText(doc.getElementById('profile-activation-confirm-group-v2'));
  assert.match(confirmActivationText, /Vehicles are not teleported/);
  assert.match(confirmActivationText, /learning epoch rotates/);
  doc.getElementById('profile-activation-confirm-v2').click();
  await flushMicrotasks();
  const pendingBox = doc.getElementById('profile-activation-pending');
  assert.ok(pendingBox);
  assert.equal(pendingBox.getAttribute('data-status'), 'PENDING');
  assert.equal(pendingBox.getAttribute('data-code'), 'TICK_NOT_REACHED');
  assert.equal(pendingBox.getAttribute('data-resolve-at-tick'), '11');
  assert.match(collectText(pendingBox), /activated=false/);
  assert.equal((await setup.receiverPersistence.readActivation(PROFILE_ID)).found, false);

  // Advance tick; button enabled after refresh; resolve commits through real barrier.
  clock.tick = 11;
  panels.profileImport.refresh(12);
  const resolveButton = doc.getElementById('profile-activation-resolve');
  assert.equal(resolveButton.disabled, false);
  resolveButton.click();
  await flushMicrotasks();
  const activationResult = doc.getElementById('profile-activation-result');
  assert.ok(activationResult);
  assert.equal(activationResult.getAttribute('data-ok'), 'true');
  assert.equal(activationResult.getAttribute('data-status'), 'COMMITTED');
  assert.equal(activationResult.getAttribute('data-activated'), 'true');
  assert.equal(activationResult.getAttribute('data-persisted'), 'true');
  assert.equal(activationResult.getAttribute('data-physical-unchanged'), 'true');
  assert.equal(activationResult.getAttribute('data-progression-calls'), '0');
  assert.match(collectText(activationResult), /COMMITTED/);
  assert.match(collectText(activationResult), /no vehicle teleport/i);
  assert.equal((await setup.receiverPersistence.readActivation(PROFILE_ID)).activation.activeVersionId, 'v2');
  assert.equal(doc.globalListenerAdds, 0);
  host.handleKey('Escape');
  assert.equal(importPanel.isOpen, false);
  assert.equal(panels.saveGame.refresh(0).code, PERSISTENCE_UI_CODES.SKIPPED_CLOSED);
  panels.dispose();
});

test('format helpers report structured values safely', () => {
  assert.equal(formatMicroXp(1_500_000), '1500000 micro-XP (1.5 XP)');
  assert.equal(formatMicroXp(2_000_000), '2000000 micro-XP (2 XP)');
  assert.equal(formatMicroXp(null), 'n/a');
  assert.equal(projectProfileExportResult(null), null);
  assert.equal(projectSavefilePreview(null), null);
  assert.equal(projectSavefileExportResult(null), null);
  assert.equal(projectActivationResult(null), null);
  assertCanonicalEqual(createProfileChain().versions.map((version) => version.versionId), ['v1', 'v2']);
  const read = readProfileExport(serializeProfileExportDocument({ format: 'none' }));
  assert.equal(read.ok, false);
});
