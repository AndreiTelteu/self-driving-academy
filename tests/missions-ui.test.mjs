/**
 * Deterministic tests for PBI 350: read-only campaign/tutorial, daily,
 * progress/XP and challenge panels over real domain read models and ports.
 * Uses an in-memory fake DOM and explicit 120 Hz tick integers; no real DOM,
 * browser, wall clock, timers, network or unseeded randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MISSIONS_PANEL_ID,
  MISSIONS_PANEL_HOTKEY,
  MISSIONS_UI_CODES,
  MISSIONS_UI_REFRESH_TICKS,
  buildMissionsProjection,
  createMissionsPanel,
  createMissionsUiService,
  formatXpMicro,
  projectCampaignReadModel,
  projectChallengesReadModel,
  projectDailyReadModel,
  projectProgressReadModel,
  projectTutorialReadModel,
} from '../src/ui/missions-panel.js';
import {
  PANEL_CLOSE_REASONS,
  PANEL_REFRESH_CODES,
  createPanelHost,
} from '../src/ui/panels.js';
import {
  CAMPAIGN_MISSION_IDS,
  createCampaign,
} from '../src/sim/campaign.js';
import {
  TUTORIAL_STEPS,
  createTutorial,
} from '../src/sim/tutorial.js';
import {
  createDailyMissions,
} from '../src/sim/daily.js';
import {
  XP_MICRO_PER_XP,
  createPlayerProgress,
} from '../src/sim/progress.js';
import {
  CHALLENGE_CAPABILITIES,
} from '../src/sim/challenges.js';
import {
  CHALLENGE_DIRECTOR_TIMINGS,
  createChallengeDirector,
} from '../src/sim/challenge-director.js';
import { assertCanonicalEqual, canonicalJSON } from './helpers/index.mjs';

const PLAYER_ID = 'player:ui:350';
const SESSION_ID = 'session:ui:350';
const WORLD_EPOCH = 0;
const RIDE_REQUEST_ID = 'ride-request:ui:350';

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
/* Real domain fixture                                                        */
/* -------------------------------------------------------------------------- */

function localDateOrdinal(localDate) {
  const [year, month, day] = localDate.split('-').map(Number);
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = month + (month > 2 ? -3 : 9);
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function makeDay(localDate = '2026-12-18', options = {}) {
  const timeZone = options.timeZone ?? 'Europe/Bucharest';
  const utcOffsetMinutes = options.utcOffsetMinutes ?? 120;
  const dayLengthMs = options.dayLengthMs ?? 86_400_000;
  const dayStartMs = localDateOrdinal(localDate) * 86_400_000 - utcOffsetMinutes * 60_000;
  return {
    timeZone,
    localDate,
    dayStartMs,
    dayLengthMs,
    utcOffsetMinutes,
    observedAtMs: dayStartMs + (options.observedOffsetMs ?? 3_600_000),
  };
}

function dailyCapabilities() {
  return {
    controls: ['AUTO', 'MANUAL', 'LEARNING'],
    vehicleClasses: ['sedan', 'compact'],
    learningKeys: ['following_time_headway', 'speed_delta_urban'],
    campaignCompleted: [],
    zones: ['zone-a', 'zone-b'],
  };
}

const ALL_ZONES = Object.freeze([
  { zoneId: 'zone-hospital', zoneType: 'HOSPITAL' },
  { zoneId: 'zone-toilet', zoneType: 'TOILET' },
  { zoneId: 'zone-service-1', zoneType: 'SERVICE', kind: 'DROPOFF' },
  { zoneId: 'zone-service-2', zoneType: 'SERVICE', kind: 'PICKUP' },
  { zoneId: 'zone-checkpoint-1', zoneType: 'CHECKPOINT' },
  { zoneId: 'zone-checkpoint-2', zoneType: 'CHECKPOINT' },
  { zoneId: 'zone-checkpoint-3', zoneType: 'CHECKPOINT' },
  { zoneId: 'zone-checkpoint-4', zoneType: 'CHECKPOINT' },
  { zoneId: 'zone-checkpoint-5', zoneType: 'CHECKPOINT' },
  { zoneId: 'zone-drift', zoneType: 'DRIFT_ZONE' },
  { zoneId: 'zone-alley', zoneType: 'DEMOLITION_ALLEY', capacity: 35 },
  { zoneId: 'zone-delivery', zoneType: 'DELIVERY' },
  { zoneId: 'zone-terminal', zoneType: 'TERMINAL' },
  { zoneId: 'zone-parking', zoneType: 'PARKING_ZONE', headingRad: 0.5 },
]);

function makeWorld(overrides = {}) {
  return {
    sessionId: SESSION_ID,
    sessionKind: 'ACADEMY',
    worldEpoch: WORLD_EPOCH,
    sessionTransferInProgress: false,
    playerTaxiId: 'taxi:ui:1',
    playerTaxi: { vehicleId: 'taxi:ui:1', driverKind: 'TAXI', status: 'AVAILABLE', controlMode: 'MANUAL', classId: 'sedan' },
    dispatchClaim: null,
    passenger: null,
    rideRequestId: RIDE_REQUEST_ID,
    pickupZone: { zoneId: 'zone-service-2', zoneType: 'SERVICE', kind: 'PICKUP' },
    zones: ALL_ZONES,
    capabilities: [...Object.values(CHALLENGE_CAPABILITIES)],
    controls: ['AUTO', 'MANUAL', 'LEARNING'],
    vehicleClasses: ['sedan', 'compact'],
    learningKeys: ['following_time_headway', 'speed_delta_urban'],
    campaignCompleted: [],
    fallbackDropoffZoneId: 'zone-service-1',
    ...overrides,
  };
}

function createDomainFixture() {
  const progress = createPlayerProgress({ playerId: PLAYER_ID });
  const campaign = createCampaign({ progress });
  const tutorial = createTutorial();
  const daily = createDailyMissions({ playerId: PLAYER_ID });
  const bound = daily.activate({ sessionId: SESSION_ID, worldEpoch: WORLD_EPOCH });
  assert.equal(bound.ok, true);
  const dailyCalendar = daily.advanceCalendar(makeDay(), dailyCapabilities());
  assert.equal(dailyCalendar.ok, true, `daily calendar refused: ${dailyCalendar.reason}`);
  const director = createChallengeDirector({
    playerId: PLAYER_ID,
    seed: 20261217,
    routePort: { probeRoute: () => ({ status: 'READY', laneCount: 6, costSeconds: 12 }) },
    progress,
  });
  const world = makeWorld();
  let clock = 0;
  const service = createMissionsUiService({
    campaign,
    tutorial,
    daily,
    progress,
    director,
    getWorld: () => world,
    getTick: () => clock,
  });
  return {
    progress,
    campaign,
    tutorial,
    daily,
    director,
    world,
    service,
    setClock(value) { clock = value; },
  };
}

function createUiRig(domain = createDomainFixture()) {
  const doc = createFakeDocument();
  const hostRef = {};
  const port = createFakePort(doc, hostRef);
  const host = createPanelHost({ document: doc, port });
  hostRef.host = host;
  const panelWrapper = createMissionsPanel({ host, service: domain.service });
  return { ...domain, doc, host, port, panelWrapper, panel: panelWrapper.panel };
}

function refreshOpenPanel(host, panel) {
  const lastTick = panel.stats().lastOutcome && Number.isInteger(panel.stats().lastOutcome.tick)
    ? panel.stats().lastOutcome.tick
    : 0;
  return host.update(lastTick + MISSIONS_UI_REFRESH_TICKS);
}

function eventObject(type, tick, payload, eventId) {
  return {
    version: 1,
    eventId,
    type,
    tick,
    sessionId: SESSION_ID,
    worldEpoch: WORLD_EPOCH,
    learningEpoch: 0,
    entities: [],
    payload,
  };
}

function makeDailyEventFactory() {
  let counter = 0;
  return (type, tick, payload) => {
    counter += 1;
    return eventObject(type, tick, payload, `ui-daily-event-${counter}`);
  };
}

function completeOneDailyRow(daily) {
  const model = daily.readModel();
  const row = model.rows.find((entry) => (
    entry.state === 'ACTIVE'
    && (entry.objectiveType === 'MANUAL_DROPOFFS' || entry.objectiveType === 'DROPOFFS')
    && entry.minRating === null
    && entry.requireComfort !== true
    && entry.mixedProportion === null
  ));
  assert.ok(row, 'daily fixture must include a simple active ride row');
  const nextEvent = makeDailyEventFactory();
  let tick = daily.tick;
  const usesManual = row.objectiveType === 'MANUAL_DROPOFFS' || row.controlRequirement === 'MANUAL';
  for (let index = 0; index < row.target; index += 1) {
    const rideId = `ride:ui:daily:${index + 1}`;
    const vehicleId = 'taxi:ui:1';
    const basePayload = { vehicleId, rideId };
    if (usesManual) {
      tick += 10;
      assert.equal(daily.advance(tick).ok, true);
      assert.equal(daily.ingestEvent(nextEvent('MANUAL_START', tick, basePayload)).ok, true);
    }
    tick += 4;
    assert.equal(daily.advance(tick).ok, true);
    assert.equal(daily.ingestEvent(nextEvent('PICKUP', tick, basePayload)).ok, true);
    tick += 20;
    assert.equal(daily.advance(tick).ok, true);
    const dropPayload = { ...basePayload };
    if (row.zone !== null) dropPayload.zoneId = row.zone;
    const drop = daily.ingestEvent(nextEvent('DROPOFF', tick, dropPayload));
    assert.equal(drop.ok, true, `daily DROPOFF refused: ${drop.reason}`);
    if (usesManual) {
      tick += 2;
      assert.equal(daily.advance(tick).ok, true);
      const end = daily.ingestEvent(nextEvent('MANUAL_END', tick, { vehicleId, rideId }));
      assert.equal(end.ok, true, `daily MANUAL_END refused: ${end.reason}`);
    }
  }
  const after = daily.readModel();
  assert.ok(after.rewards.length >= 1, 'completing the daily row must grant a real reward row');
  return after;
}

function completeCampaignStage1(campaign) {
  assert.equal(campaign.advance(10).ok, true);
  assert.equal(campaign.observeTaxiSelection({ vehicleId: 'taxi:ui:1', driverKind: 'TAXI', tick: 10 }).ok, true);
  const send = (type, tick, payload, id) => {
    assert.equal(campaign.advance(tick).ok, true);
    const result = campaign.ingestEvent(eventObject(type, tick, payload, id));
    assert.equal(result.ok, true, `campaign ${type} refused: ${result.reason}`);
    return result;
  };
  send('MANUAL_START', 20, { vehicleId: 'taxi:ui:1', rideId: 'ride:campaign:1' }, 'ui-campaign-manual');
  send('PICKUP', 30, { vehicleId: 'taxi:ui:1', rideId: 'ride:campaign:1' }, 'ui-campaign-pickup');
  const drop = send('DROPOFF', 40, { vehicleId: 'taxi:ui:1', rideId: 'ride:campaign:1' }, 'ui-campaign-drop');
  return drop;
}

/* -------------------------------------------------------------------------- */
/* Projection tests                                                           */
/* -------------------------------------------------------------------------- */

test('pure projections copy real domain read models without inventing data or recomputing verdicts', () => {
  const domain = createDomainFixture();
  const before = {
    campaign: canonicalJSON(domain.campaign.readModel()),
    tutorial: canonicalJSON(domain.tutorial.readModel()),
    daily: canonicalJSON(domain.daily.readModel()),
    progress: canonicalJSON(domain.progress.readModel()),
    challenges: canonicalJSON(domain.director.panelView()),
  };
  const projection = buildMissionsProjection({
    campaign: domain.campaign,
    tutorial: domain.tutorial,
    daily: domain.daily,
    progress: domain.progress,
    director: domain.director,
    tick: 0,
  });
  assert.equal(projection.ok, true);
  assert.equal(Object.isFrozen(projection), true);

  // Campaign: 8 stages + standalone comfort mission with applied definition version.
  const campaignModel = domain.campaign.readModel();
  assert.equal(projection.campaign.ok, true);
  assert.equal(projection.campaign.stages.length, 8);
  assert.equal(projection.campaign.comfort.missionId, 'campaign-5-comfort-ride');
  assert.equal(projection.campaign.definitionVersion, campaignModel.definitionVersion);
  assert.equal(projection.campaign.stages[0].missionId, CAMPAIGN_MISSION_IDS[0]);
  assert.equal(projection.campaign.stages[0].state, campaignModel.stages[0].state);
  assert.equal(projection.campaign.stages[0].definitionVersion, campaignModel.stages[0].definitionVersion);
  assert.deepEqual(
    JSON.parse(JSON.stringify(projection.campaign.stages[0].objectives)),
    JSON.parse(JSON.stringify(campaignModel.stages[0].objectives)),
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(projection.campaign.stages[0].rewards)),
    JSON.parse(JSON.stringify(campaignModel.stages[0].rewards.map((reward) => ({
      ...reward,
      amountText: formatXpMicro(reward.amountMicroXp),
    })))),
  );
  assert.equal(projection.campaign.comfort.replay.profileSource, 'CURRENT');

  // Daily: real three rows with timezone/offset/reset and authored rewards.
  const dailyModel = domain.daily.readModel();
  assert.equal(projection.daily.ok, true);
  assert.equal(projection.daily.rows.length, 3);
  assert.equal(projection.daily.summary.dailyDate, '2026-12-18');
  assert.equal(projection.daily.summary.calendarTimeZone, 'Europe/Bucharest');
  assert.equal(projection.daily.summary.utcOffsetMinutes, 120);
  assert.equal(projection.daily.summary.resetAtMs, dailyModel.set.expiresAt);
  assert.equal(projection.daily.rewards.length, 0);
  for (let index = 0; index < 3; index += 1) {
    assert.equal(projection.daily.rows[index].instanceId, dailyModel.rows[index].instanceId);
    assert.equal(projection.daily.rows[index].progress, dailyModel.rows[index].progress);
    assert.equal(projection.daily.rows[index].target, dailyModel.rows[index].target);
    assert.equal(projection.daily.rows[index].state, dailyModel.rows[index].state);
    assert.equal(projection.daily.rows[index].closeReason, dailyModel.rows[index].closeReason);
    assert.equal(projection.daily.rows[index].reward, null);
    assert.equal(projection.daily.rows[index].rewardPromised.amountMicroXp, 100 * XP_MICRO_PER_XP);
  }

  // Tutorial and progress copy real fields and keep the 12-row history cap.
  const tutorialModel = domain.tutorial.readModel();
  assert.equal(projection.tutorial.ok, true);
  assert.equal(projection.tutorial.summary.started, tutorialModel.started);
  assert.equal(projection.tutorial.steps.length, 0);
  const progressModel = domain.progress.readModel();
  assert.equal(projection.progress.ok, true);
  assert.equal(projection.progress.summary.balanceMicroXp, progressModel.balanceMicroXp);
  assert.equal(projection.progress.summary.level, progressModel.level);
  assert.equal(projection.progress.summary.activePlaySeconds, progressModel.activePlaySeconds);
  assert.deepEqual(
    JSON.parse(JSON.stringify(projection.progress.summary.levelProgress)),
    JSON.parse(JSON.stringify(progressModel.levelProgress)),
  );
  assert.equal(projection.progress.historyEntries.length, 0);
  for (let index = 0; index < 16; index += 1) {
    const credited = domain.progress.creditDaily({
      playerId: PLAYER_ID,
      instanceId: `extra-daily-${index}`,
      kind: 'XP',
      type: 'XP',
      status: 'GRANTED',
      amountMicroXp: XP_MICRO_PER_XP,
      tick: index + 1,
    });
    assert.equal(credited.ok, true);
  }
  const fullProgress = domain.progress.readModel();
  const cappedProjection = projectProgressReadModel(fullProgress);
  assert.equal(cappedProjection.historyEntries.length, 12);
  assert.equal(cappedProjection.summary.entryCount, 16);
  const expectedIds = fullProgress.entries.slice(-12).reverse().map((entry) => entry.entryId);
  assert.deepEqual(cappedProjection.historyEntries.map((entry) => entry.entryId), expectedIds);
  assert.equal(cappedProjection.summary.balanceMicroXp, 16 * XP_MICRO_PER_XP);
  assert.equal(cappedProjection.summary.level, fullProgress.level);

  // Challenges: panelView fields/actions/disabled reasons copied verbatim.
  const panelModel = domain.director.panelView();
  assert.equal(projection.challenges.ok, true);
  assert.equal(projection.challenges.summary.offersEnabled, panelModel.offersEnabled);
  assert.equal(projection.challenges.summary.offerDue, panelModel.offerDue);
  assert.deepEqual(
    JSON.parse(JSON.stringify(projection.challenges.actions)),
    JSON.parse(JSON.stringify(panelModel.actions)),
  );
  assert.equal(projection.challenges.actions.accept.enabled, false);
  assert.equal(projection.challenges.actions.accept.reason, 'NO_OFFER');
  assert.equal(projection.challenges.actions.tryAgain.enabled, false);
  assert.equal(projection.challenges.actions.tryAgain.disabledReason, 'NO_ACTIVE_INSTANCE');
  assert.equal(projection.challenges.records.length, 0);

  const progressAfterCredits = canonicalJSON(domain.progress.readModel());
  // Reading/projecting never mutates campaign/tutorial/daily/progress/director state.
  assert.equal(canonicalJSON(domain.campaign.readModel()), before.campaign);
  assert.equal(canonicalJSON(domain.tutorial.readModel()), before.tutorial);
  assert.equal(canonicalJSON(domain.daily.readModel()), before.daily);
  assert.equal(canonicalJSON(domain.progress.readModel()), progressAfterCredits);
  assert.equal(canonicalJSON(domain.director.panelView()), before.challenges);

  // Deterministic repeated projection.
  const second = buildMissionsProjection({
    campaign: domain.campaign,
    tutorial: domain.tutorial,
    daily: domain.daily,
    progress: domain.progress,
    director: domain.director,
    tick: 0,
  });
  assertCanonicalEqual(second, buildMissionsProjection({
    campaign: domain.campaign,
    tutorial: domain.tutorial,
    daily: domain.daily,
    progress: domain.progress,
    director: domain.director,
    tick: 0,
  }));
  // Individual pure helpers reject malformed models with an explicit unavailable code.
  assert.equal(projectCampaignReadModel(null).code, MISSIONS_UI_CODES.READ_MODEL_UNAVAILABLE);
  assert.equal(projectTutorialReadModel(null).code, MISSIONS_UI_CODES.READ_MODEL_UNAVAILABLE);
  assert.equal(projectDailyReadModel(null).code, MISSIONS_UI_CODES.READ_MODEL_UNAVAILABLE);
  assert.equal(projectProgressReadModel(null).code, MISSIONS_UI_CODES.READ_MODEL_UNAVAILABLE);
  assert.equal(projectChallengesReadModel(null).code, MISSIONS_UI_CODES.READ_MODEL_UNAVAILABLE);
});

/* -------------------------------------------------------------------------- */
/* Accessibility / read budgets                                               */
/* -------------------------------------------------------------------------- */

test('missions panel is accessible, costs nothing closed, refreshes at <=10 Hz and adds no global listeners', () => {
  const rig = createUiRig();
  const { panel, panelWrapper, host, doc, port, service } = rig;
  assert.equal(panelWrapper.id, MISSIONS_PANEL_ID);
  assert.equal(MISSIONS_PANEL_HOTKEY, 'F4');
  assert.equal(panel.isOpen, false);
  assert.equal(panel.dialog.hidden, true);
  assert.equal(doc.globalListenerAdds, 0);
  assert.equal(panel.stats().reads, 0);
  assert.equal(panel.stats().renders, 0);
  assert.equal(service.stats().reads, 0);
  assert.equal(panel.refresh(0).code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(panel.refresh(0).reads, 0);
  assert.equal(panel.refresh(0).renders, 0);
  assert.equal(panel.stats().reads, 0);
  assert.equal(service.stats().reads, 0);
  assert.equal(host.handleKey('Escape'), false);

  const opened = host.open(MISSIONS_PANEL_ID, { tick: 0 });
  assert.equal(opened.ok, true);
  assert.equal(opened.code, 'OPENED');
  assert.equal(opened.refresh.code, PANEL_REFRESH_CODES.REFRESHED);
  assert.equal(panel.isOpen, true);
  assert.equal(port.paused, true);
  assert.equal(service.stats().reads, 1);
  assert.equal(panel.stats().reads, 1);
  assert.equal(panel.stats().renders, 1);
  const dialog = panel.dialog;
  assert.equal(dialog.getAttribute('role'), 'dialog');
  assert.equal(dialog.getAttribute('aria-modal'), 'true');
  const title = doc.getElementById(dialog.getAttribute('aria-labelledby'));
  const description = doc.getElementById(dialog.getAttribute('aria-describedby'));
  assert.equal(title.textContent, 'Missions & progress');
  assert.match(description.textContent, /Read-only projections/);
  assert.equal(isAncestor(dialog, doc.activeElement), true, 'focus must enter the dialog');
  assert.equal(doc.activeElement, panel.closeButton);
  const buttons = collectElements(dialog, 'button');
  assert.ok(buttons.length >= 12);
  for (const button of buttons) assert.equal(button.getAttribute('type'), 'button');

  // All five surfaces render as labelled sections.
  for (const section of ['campaign', 'tutorial', 'daily', 'progress', 'challenges']) {
    const node = doc.getElementById(`missions-section-${section}`);
    assert.ok(node, `missing ${section} section`);
    assert.equal(node.getAttribute('data-missions-section'), section);
  }
  const stages = doc.getElementById('missions-campaign-stages').children;
  assert.equal(stages.length, 9, '8 stages plus standalone comfort mission');
  const stage1 = doc.getElementById(`missions-stage-${CAMPAIGN_MISSION_IDS[0]}`);
  assert.equal(stage1.getAttribute('data-state'), 'AVAILABLE');
  assert.equal(stage1.getAttribute('data-attempt-state'), '');
  assert.equal(stage1.getAttribute('data-failure'), '');
  assert.equal(stage1.getAttribute('data-replay'), 'false');
  assert.equal(stage1.getAttribute('data-definition-version'), '1');
  assert.match(collectText(stage1), /Definition|definition version 1/);
  assert.match(collectText(stage1), /Objectives:/);
  assert.match(collectText(stage1), /Rewards \(authored\):/);
  assert.match(collectText(stage1), /100 XP/);
  assert.equal(doc.getElementById('missions-tutorial-steps').children.length, 0);
  assert.equal(doc.getElementById('missions-daily-rows').children.length, 3);
  assert.match(doc.getElementById('missions-daily-summary').textContent, /Europe\/Bucharest/);
  assert.match(doc.getElementById('missions-daily-summary').textContent, /UTC offset 120 min/);
  assert.match(doc.getElementById('missions-daily-summary').textContent, /reset at expiresAt/);
  const dailyProgressBars = doc.getElementById('missions-daily-rows').children
    .flatMap((row) => collectElements(row, 'div'))
    .filter((node) => node.getAttribute('role') === 'progressbar');
  assert.equal(dailyProgressBars.length, 3);
  for (const bar of dailyProgressBars) {
    assert.equal(bar.getAttribute('aria-valuemin'), '0');
    assert.ok(bar.getAttribute('aria-valuemax') !== null);
    assert.ok(bar.getAttribute('aria-valuenow') !== null);
    assert.equal(bar.getAttribute('aria-label').includes('objective progress'), true);
  }
  assert.equal(doc.getElementById('missions-progress-summary').getAttribute('data-level'), '1');
  assert.equal(doc.getElementById('missions-progress-summary').getAttribute('data-balance-micro-xp'), '0');
  assert.equal(doc.getElementById('missions-progress-history').children.length, 1);
  assert.match(collectText(doc.getElementById('missions-progress-history')), /No XP entries yet/);
  assert.equal(doc.getElementById('missions-progress-daily').children.length, 2);
  assert.equal(doc.getElementById('missions-progress-daily-rows').children.length, 3);
  assert.equal(doc.getElementById('missions-daily-claim').getAttribute('type'), 'button');
  assert.equal(doc.getElementById('missions-daily-retry'), null);
  const accept = doc.getElementById('missions-challenge-accept');
  assert.equal(accept.disabled, true);
  assert.equal(accept.getAttribute('disabled') === null || accept.disabled, true);
  assert.equal(accept.getAttribute('data-disabled-reason'), 'NO_OFFER');
  assert.match(doc.getElementById('missions-challenge-accept-reason').textContent, /NO_OFFER/);
  assert.match(collectText(doc.getElementById('missions-challenge-records')), /No challenge records yet/);
  assert.equal(doc.getElementById('missions-challenge-daily-rows').children.length, 3);
  const text = collectText(dialog);
  assert.match(text, /Read-only projection/);
  assert.equal(/XP loss|lost XP|pierdere|penaliz|\bpenalt/i.test(text), false, 'panel text must not promise lost XP or penalties');
  assert.match(text, /No daily reward rows granted yet|Reward promised \(authored\)/);

  // Open refresh is throttled to <=10 Hz (12 fixed ticks at 120 Hz).
  const throttled = host.update(6);
  assert.equal(throttled.code, PANEL_REFRESH_CODES.SKIPPED_THROTTLED);
  assert.equal(throttled.reads, 0);
  assert.equal(throttled.renders, 0);
  assert.equal(service.stats().reads, 1);
  const allowed = host.update(MISSIONS_UI_REFRESH_TICKS);
  assert.equal([PANEL_REFRESH_CODES.REFRESHED, PANEL_REFRESH_CODES.SKIPPED_UNCHANGED].includes(allowed.code), true);
  assert.equal(allowed.reads, 1);
  assert.equal(service.stats().reads, 2);

  // Focus trap and Escape restoration through the host port.
  for (let index = 0; index < 6; index += 1) {
    host.handleKey('Tab');
    assert.equal(isAncestor(dialog, doc.activeElement), true, 'Tab must stay inside the dialog');
  }
  for (let index = 0; index < 6; index += 1) {
    host.handleKey('Tab', { shiftKey: true });
    assert.equal(isAncestor(dialog, doc.activeElement), true, 'Shift+Tab must stay inside the dialog');
  }
  const closed = host.handleKey('Escape');
  assert.equal(closed, true);
  assert.equal(panel.isOpen, false);
  assert.equal(panel.lastCloseReason, PANEL_CLOSE_REASONS.ESCAPE);
  assert.equal(port.paused, false);
  assert.equal(panel.dialog.hidden, true);
  const readsAfterClose = service.stats().reads;
  const closedRefresh = panel.refresh(24);
  assert.equal(closedRefresh.code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(closedRefresh.reads, 0);
  assert.equal(closedRefresh.renders, 0);
  assert.equal(service.stats().reads, readsAfterClose);
  assert.equal(doc.globalListenerAdds, 0);

  // Reopen while previously paused restores the exact paused state.
  port.paused = true;
  assert.equal(host.open(MISSIONS_PANEL_ID, { tick: 24 }).ok, true);
  host.handleKey('Escape');
  assert.equal(panel.isOpen, false);
  assert.equal(port.paused, true);
  assert.equal(doc.globalListenerAdds, 0);
  panelWrapper.dispose();
  assert.equal(doc.globalListenerAdds, 0);
});

/* -------------------------------------------------------------------------- */
/* Campaign / tutorial real intents + refusals                                */
/* -------------------------------------------------------------------------- */

test('campaign and tutorial buttons trigger real domain ports and display real refusals', () => {
  const rig = createUiRig();
  const { panel, panelWrapper, host, doc, campaign, tutorial, progress, service } = rig;
  host.open(MISSIONS_PANEL_ID, { tick: 0 });
  const status = () => panel.status.textContent;
  const stage1Id = CAMPAIGN_MISSION_IDS[0];
  const stage2Id = CAMPAIGN_MISSION_IDS[1];

  // Locked stage start refusal from the real campaign controller.
  doc.getElementById(`missions-campaign-start-${stage2Id}`).click();
  assert.match(status(), /STAGE_LOCKED/);
  assert.match(status(), /missing prerequisite campaign-1-first-taxi/);
  assert.equal(campaign.getStage(stage2Id).state, 'LOCKED');

  // Start stage 1 through the button -> real STARTED + auto-refreshed projection.
  doc.getElementById(`missions-campaign-start-${stage1Id}`).click();
  assert.match(status(), /STARTED/);
  assert.equal(campaign.getStage(stage1Id).state, 'ACTIVE');
  assert.equal(doc.getElementById(`missions-stage-${stage1Id}`).getAttribute('data-state'), 'ACTIVE');
  assert.equal(doc.getElementById(`missions-stage-${stage1Id}`).getAttribute('data-attempt'), '1');

  // Starting an already active stage and replaying before terminal are real refusals.
  doc.getElementById(`missions-campaign-start-${stage1Id}`).click();
  assert.match(status(), /INSTANCE_ALREADY_ACTIVE/);
  doc.getElementById(`missions-campaign-replay-${stage1Id}`).click();
  assert.match(status(), /INSTANCE_ALREADY_ACTIVE/);
  assert.equal(campaign.getStage(stage1Id).attempt, 1);

  // Real stage-1 facts settle the reward and credit XP once.
  const drop = completeCampaignStage1(campaign);
  assert.equal(drop.settlements.length, 1);
  assert.equal(drop.settlements[0].settlement.status, 'SETTLED');
  assert.equal(progress.readModel().balanceMicroXp, 100 * XP_MICRO_PER_XP);
  refreshOpenPanel(host, panel);
  const completedStage = doc.getElementById(`missions-stage-${stage1Id}`);
  assert.equal(completedStage.getAttribute('data-state'), 'COMPLETED');
  assert.equal(completedStage.getAttribute('data-settlement-status'), 'SETTLED');
  assert.match(collectText(completedStage), /100 XP/);
  assert.match(collectText(completedStage), /rewards granted/i);
  assert.equal(doc.getElementById(`missions-stage-${stage2Id}`).getAttribute('data-state'), 'AVAILABLE');

  // Replay of a completed stage creates attempt 2 and reports it truthfully.
  doc.getElementById(`missions-campaign-replay-${stage1Id}`).click();
  assert.match(status(), /REPLAYED/);
  assert.equal(campaign.getStage(stage1Id).attempt, 2);
  assert.equal(doc.getElementById(`missions-stage-${stage1Id}`).getAttribute('data-attempt'), '2');
  assert.equal(doc.getElementById(`missions-stage-${stage1Id}`).getAttribute('data-replay'), 'true');

  // Tutorial actions all go through the real tutorial state machine.
  doc.getElementById('missions-tutorial-pause').click();
  assert.match(status(), /TUTORIAL_NOT_STARTED/);
  doc.getElementById('missions-tutorial-start').click();
  assert.match(status(), /STARTED/);
  assert.equal(tutorial.readModel().currentStep, TUTORIAL_STEPS[0]);
  assert.equal(doc.getElementById('missions-tutorial-steps').children.length, 5);
  doc.getElementById('missions-tutorial-start').click();
  assert.match(status(), /TUTORIAL_ALREADY_ACTIVE/);
  doc.getElementById('missions-tutorial-pause').click();
  assert.match(status(), /PAUSED/);
  assert.equal(doc.getElementById('missions-tutorial-summary').getAttribute('data-state'), 'PAUSED');
  doc.getElementById('missions-tutorial-resume').click();
  assert.match(status(), /ACTIVE/);
  doc.getElementById('missions-tutorial-retry').click();
  assert.match(status(), /RETRIED/);
  assert.equal(doc.getElementById('missions-tutorial-summary').getAttribute('data-attempt'), '2');
  doc.getElementById('missions-tutorial-skip-step').click();
  assert.match(status(), /STEP_SKIPPED/);
  doc.getElementById('missions-tutorial-skip-tutorial').click();
  assert.match(status(), /TUTORIAL_SKIPPED/);
  assert.equal(tutorial.readModel().state, 'COMPLETED');
  assert.equal(tutorial.readModel().completedBy, 'SKIP');
  assert.equal(doc.getElementById('missions-tutorial-summary').getAttribute('data-completed-by'), 'SKIP');
  doc.getElementById('missions-tutorial-start').click();
  assert.match(status(), /TUTORIAL_ALREADY_COMPLETED/);
  assert.equal(tutorial.readModel().profileWrites, 0);
  assert.equal(tutorial.readModel().learningJobs, 0);
  assert.equal(tutorial.readModel().xpWrites, 0);

  const stats = service.stats();
  assert.ok(stats.intents >= 14);
  assert.ok(stats.refusals >= 5);
  assert.equal(doc.globalListenerAdds, 0);
  panelWrapper.dispose();
});

/* -------------------------------------------------------------------------- */
/* Daily claim + duplicate handling and progress history                     */
/* -------------------------------------------------------------------------- */

test('daily claim sends real credit intents and shows real granted/duplicate results without adding XP twice', () => {
  const rig = createUiRig();
  const { panel, panelWrapper, host, doc, daily, progress, service } = rig;
  host.open(MISSIONS_PANEL_ID, { tick: 0 });
  const status = () => panel.status.textContent;

  // No reward rows granted yet -> truthful empty-result status, no balance change.
  doc.getElementById('missions-daily-claim').click();
  assert.match(status(), /NO_REWARDS_GRANTED/);
  assert.equal(progress.readModel().balanceMicroXp, 0);

  // Completing a row through real daily ingestion grants the authored reward row.
  const afterComplete = completeOneDailyRow(daily);
  assert.ok(afterComplete.rewards.length >= 1);
  assert.equal(progress.readModel().balanceMicroXp, 0, 'ward must not be credited before the claim port is called');
  refreshOpenPanel(host, panel);
  const grantedReward = afterComplete.rewards[0];
  assert.equal(doc.getElementById(`missions-daily-row-${afterComplete.rows.find((row) => row.reward)?.slot}`).getAttribute('data-reward-granted'), 'true');
  assert.match(collectText(doc.getElementById('missions-daily-rows')), /reward granted: GRANTED/);
  assert.match(collectText(doc.getElementById('missions-daily-rows')), /Reward promised \(authored\)/);
  assert.match(collectText(doc.getElementById('missions-daily-rows')), new RegExp(grantedReward.amountMicroXp));

  // First claim credits real XP exactly once through progress.creditDaily.
  doc.getElementById('missions-daily-claim').click();
  assert.match(status(), /CREDITED/);
  const expectedBalance = afterComplete.rewards.length * grantedReward.amountMicroXp;
  const creditedModel = progress.readModel();
  assert.equal(creditedModel.balanceMicroXp, afterComplete.rewards.reduce((sum, reward) => sum + reward.amountMicroXp, 0));
  assert.equal(creditedModel.balanceMicroXp, expectedBalance);
  assert.equal(creditedModel.entries.length, afterComplete.rewards.length);
  assert.equal(creditedModel.debits, 0);

  // Second claim is a real DUPLICATE with zero added XP and no ledger growth.
  const balanceAfterFirst = creditedModel.balanceMicroXp;
  const entriesAfterFirst = creditedModel.entries.length;
  doc.getElementById('missions-daily-claim').click();
  assert.match(status(), /DUPLICATE/);
  assert.equal(progress.readModel().balanceMicroXp, balanceAfterFirst);
  assert.equal(progress.readModel().entries.length, entriesAfterFirst);
  assert.equal(service.stats().duplicates >= 1, true);

  // Progress panel shows the real ledger entries/history (max 12) and level progress.
  refreshOpenPanel(host, panel);
  const progressSummary = doc.getElementById('missions-progress-summary');
  assert.equal(progressSummary.getAttribute('data-balance-micro-xp'), String(balanceAfterFirst));
  assert.equal(progressSummary.getAttribute('data-level'), String(progress.readModel().level));
  assert.equal(progressSummary.getAttribute('data-active-play-ms'), String(progress.readModel().activePlayMs));
  const historyRows = doc.getElementById('missions-progress-history').children;
  assert.equal(historyRows.length, Math.min(12, progress.readModel().entries.length));
  for (const row of historyRows) {
    assert.equal(row.getAttribute('data-cause-type'), 'DAILY');
    assert.match(collectText(row), /\+100 XP/);
  }
  const levelBar = doc.getElementById('missions-progress-level-bar');
  assert.equal(levelBar.getAttribute('role'), 'progressbar');
  assert.equal(levelBar.getAttribute('aria-valuenow'), String(progress.readModel().levelProgress.progressMicroXp));
  assert.equal(levelBar.getAttribute('aria-valuemax'), String(progress.readModel().levelProgress.requiredMicroXp));
  assert.match(collectText(levelBar), /Level \d+ progress/);
  assert.match(collectText(doc.getElementById('missions-progress-daily-content')), /control requirement/);
  assert.match(collectText(doc.getElementById('missions-progress-daily-content')), /reset at expiresAt/);
  assert.equal(/XP loss|lost XP|pierdere|penaliz|\bpenalt/i.test(collectText(panel.dialog)), false);
  assert.equal(doc.globalListenerAdds, 0);
  panelWrapper.dispose();
});

/* -------------------------------------------------------------------------- */
/* Challenges: real offer lifecycle, duplicates, refusals, reactions          */
/* -------------------------------------------------------------------------- */

test('challenge buttons send real director intents, display refusals/duplicates and show real reactions', () => {
  const rig = createUiRig();
  const { panel, panelWrapper, host, doc, director, progress, service } = rig;
  host.open(MISSIONS_PANEL_ID, { tick: 0 });
  const status = () => panel.status.textContent;

  // Request too early -> real ACTIVE_PLAY_REQUIRED refusal.
  doc.getElementById('missions-challenge-request-offer').click();
  assert.match(status(), /ACTIVE_PLAY_REQUIRED/);
  assert.equal(director.readModel().activeOffer, null);

  // Offer toggle is a real setOffersEnabled port.
  doc.getElementById('missions-challenge-toggle-offers').click();
  assert.match(status(), /OFFERS_DISABLED/);
  assert.equal(director.readModel().offersEnabled, false);
  assert.equal(doc.getElementById('missions-challenges-summary').getAttribute('data-offers-enabled'), 'false');
  doc.getElementById('missions-challenge-toggle-offers').click();
  assert.match(status(), /OFFERS_ENABLED/);
  assert.equal(director.readModel().offersEnabled, true);

  // Advance the real director clock to the first allowed offer window.
  assert.equal(director.advance(CHALLENGE_DIRECTOR_TIMINGS.initialOfferDelayTicks).ok, true);
  doc.getElementById('missions-challenge-request-offer').click();
  assert.match(status(), /OFFERED/);
  const offered = director.readModel();
  assert.ok(offered.activeOffer, 'director must create a real offer');
  const offerId = offered.activeOffer.offerId;
  assert.equal(doc.getElementById('missions-challenge-offer').getAttribute('data-offer-id'), offerId);
  assert.equal(doc.getElementById('missions-challenge-offer').getAttribute('data-instance-id'), offered.activeOffer.instanceId);
  assert.match(collectText(doc.getElementById('missions-challenge-offer')), new RegExp(offered.activeOffer.title));
  assert.match(collectText(doc.getElementById('missions-challenge-offer')), /Premise:/);
  assert.match(collectText(doc.getElementById('missions-challenge-offer')), /Deadline tick:/);
  assert.equal(doc.getElementById('missions-challenge-accept').disabled, false);
  assert.equal(doc.getElementById('missions-challenge-decline').disabled, false);
  assert.equal(doc.getElementById('missions-challenge-retry').disabled, true);
  assert.match(doc.getElementById('missions-challenge-retry-reason').textContent, /NO_ACTIVE_INSTANCE/);

  // Accept through the native button; duplicate accept through the same panel port.
  const balanceBefore = progress.readModel().balanceMicroXp;
  doc.getElementById('missions-challenge-accept').click();
  assert.match(status(), /ACCEPTED/);
  const instanceId = director.readModel().activeInstance.instanceId;
  assert.equal(director.readModel().activeOffer, null);
  assert.equal(director.readModel().activeInstance.state, 'ACCEPTED');
  assert.equal(progress.readModel().balanceMicroXp, balanceBefore);
  const duplicate = panel.sendIntent('challengeAccept', {});
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.code, MISSIONS_UI_CODES.DUPLICATE);
  assert.equal(duplicate.duplicate, true);
  assert.match(status(), /DUPLICATE/);
  assert.equal(director.readModel().activeInstance.instanceId, instanceId);
  assert.equal(service.stats().duplicates >= 1, true);

  // Retry while active is a real refusal.
  const retryWhileActive = panel.sendIntent('challengeRetry', {});
  assert.equal(retryWhileActive.ok, false);
  assert.equal(retryWhileActive.reason, 'NOT_FAILED');
  assert.match(status(), /NOT_FAILED/);

  // Fail the real instance by deadline, then retry via the enabled button.
  const active = director.readModel().activeInstance;
  assert.equal(director.advance(active.deadlineTick + 1).ok, true);
  const failed = director.readModel();
  assert.equal(failed.activeInstance, null);
  assert.equal(failed.lastResult.state, 'FAILED');
  assert.equal(failed.lastResult.terminalReason, 'DEADLINE_EXPIRED');
  refreshOpenPanel(host, panel);
  assert.match(collectText(doc.getElementById('missions-challenge-last-result')), /DEADLINE_EXPIRED/);
  assert.match(collectText(doc.getElementById('missions-challenge-last-result')), /XP statement:/);
  assert.match(collectText(doc.getElementById('missions-challenge-last-result')), /Reaction:/);
  assert.equal(doc.getElementById('missions-challenge-retry').disabled, false);
  assert.equal(doc.getElementById('missions-challenge-retry').getAttribute('data-disabled-reason'), '');
  doc.getElementById('missions-challenge-retry').click();
  assert.match(status(), /ACTIVE/);
  const retried = director.readModel().activeInstance;
  assert.ok(retried);
  assert.notEqual(retried.instanceId, instanceId);
  assert.equal(retried.attempt, active.attempt + 1);
  assert.equal(retried.state, 'ACTIVE');
  assert.equal(progress.readModel().balanceMicroXp, balanceBefore);
  assert.equal(doc.getElementById('missions-challenge-instance').getAttribute('data-instance-id'), retried.instanceId);

  // Continue driving sends an intent and closes the dialog, restoring focus/pause.
  doc.getElementById('missions-challenge-continue').click();
  assert.equal(panel.isOpen, false);
  assert.equal(rig.port.paused, false);
  assert.equal(doc.globalListenerAdds, 0);
  panelWrapper.dispose();
});

test('challenge decline shows the real closed reaction/XP statement and grants no XP', () => {
  const rig = createUiRig();
  const { panel, panelWrapper, host, doc, director, progress } = rig;
  assert.equal(director.advance(CHALLENGE_DIRECTOR_TIMINGS.initialOfferDelayTicks).ok, true);
  const offered = director.requestOffer(rig.world);
  assert.equal(offered.ok, true, `offer refused: ${offered.reason}`);
  host.open(MISSIONS_PANEL_ID, { tick: CHALLENGE_DIRECTOR_TIMINGS.initialOfferDelayTicks });
  const balanceBefore = progress.readModel().balanceMicroXp;
  doc.getElementById('missions-challenge-decline').click();
  assert.match(panel.status.textContent, /DECLINED/);
  const model = director.readModel();
  assert.equal(model.activeOffer, null);
  assert.equal(model.lastResult.state, 'DECLINED');
  assert.equal(model.lastResult.terminalReason, 'DECLINED');
  assert.equal(model.lastResult.rewardGranted, false);
  assert.equal(model.lastResult.xpDelta ?? 0, 0);
  assert.equal(model.lastResult.reaction.tone, 'NEUTRAL');
  assert.equal(progress.readModel().balanceMicroXp, balanceBefore);
  assert.equal(progress.readModel().entries.length, 0);
  const lastResultNode = doc.getElementById('missions-challenge-last-result');
  assert.equal(lastResultNode.getAttribute('data-state'), 'DECLINED');
  assert.match(collectText(lastResultNode), /No XP is lost/);
  assert.match(collectText(lastResultNode), /Reaction:/);
  assert.match(collectText(lastResultNode), /XP statement:/);
  assert.equal(lastResultNode.getAttribute('data-reward-granted'), null);
  // The disabled Accept/Decline actions expose the domain's explicit reason.
  assert.equal(doc.getElementById('missions-challenge-accept').disabled, true);
  assert.equal(doc.getElementById('missions-challenge-accept').getAttribute('data-disabled-reason'), 'NO_OFFER');
  assert.equal(doc.getElementById('missions-challenge-decline').disabled, true);
  assert.equal(doc.globalListenerAdds, 0);
  panelWrapper.dispose();
  void panel;
});
