/**
 * Deterministic tests for PBI 347: fleet/rides panel, mode/ride HUD projection,
 * map markers and host key collision handling. Uses a fake DOM, explicit
 * 120 Hz ticks and real read-model shapes; no browser, wall clock, timers or
 * unseeded randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FLEET_FILTERS,
  FLEET_HOST_KEY_POLICY,
  FLEET_PANEL_HOTKEY,
  FLEET_PANEL_REASONS,
  FLEET_UI_CODES,
  FLEET_UI_REFRESH_TICKS,
  createFleetPanel,
  createFleetUiService,
  projectFleetPanel,
  resolveFleetHostKey,
} from '../src/ui/fleet-panel.js';
import {
  TAXI_HUD_REASONS,
  TAXI_HUD_REFRESH_TICKS,
  createTaxiHudService,
  normalizeEtaForHud,
  projectFleetMarkerLayer,
  projectTaxiHud,
} from '../src/ui/taxi-hud.js';
import { KPI_PANEL_HOTKEY } from '../src/ui/kpi-panel.js';
import { MISSIONS_PANEL_HOTKEY } from '../src/ui/missions-panel.js';
import { PANEL_CLOSE_REASONS, PANEL_REFRESH_CODES, createPanelHost } from '../src/ui/panels.js';
import { BASE_COMMAND_BINDINGS, BASE_RESERVED_KEYS } from '../src/sim/modes.js';
import { createSettings, SETTINGS_REASONS } from '../src/core/settings.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TAXI_1 = 'vehicle:shuto:live:TAXI:0001';
const TAXI_2 = 'vehicle:shuto:live:TAXI:0002';
const TAXI_3 = 'vehicle:shuto:live:TAXI:0003';
const TAXI_4 = 'vehicle:shuto:live:TAXI:0004';
const TAXI_5 = 'vehicle:shuto:live:TAXI:0005';
const TAXI_6 = 'vehicle:shuto:live:TAXI:0006';
const TAXI_7 = 'vehicle:shuto:live:TAXI:0007';
const CIV_1 = 'vehicle:shuto:live:CIVILIAN:0001';
const CIV_2 = 'vehicle:shuto:live:CIVILIAN:0002';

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
    return this.attributes.has(String(name)) ? this.attributes.get(String(name)) : null;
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

function findButton(root, attribute, value) {
  return collectElements(root, (node) => node.tagName === 'BUTTON' && node.getAttribute(attribute) === value)[0] || null;
}

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

function makeActor(vehicleId, driverKind, overrides = {}) {
  const slot = Number(vehicleId.slice(-4));
  return {
    vehicleId,
    driverKind,
    classId: slot % 2 === 0 ? 'compact' : 'sedan',
    slot,
    profileId: 'profile-academy-local',
    incarnation: 1,
    tick: 100,
    x: slot * 10,
    y: 0,
    z: -slot * 12,
    yaw: 0,
    speedMps: 4.5,
    laneId: `lane:${slot}`,
    laneStatus: 'ON_LANE',
    controlMode: 'AUTO',
    appliedProfileVersion: 'profile-academy-local-v1',
    selected: false,
    playerSeat: false,
    blocked: false,
    blockedReason: null,
    health: 'AVAILABLE',
    ...overrides,
  };
}

function makeFleetFixture() {
  const actors = [
    makeActor(TAXI_1, 'TAXI', { selected: true }),
    makeActor(TAXI_2, 'TAXI', { controlMode: 'MANUAL', playerSeat: true }),
    makeActor(TAXI_3, 'TAXI', { health: 'DAMAGED', appliedProfileVersion: null }),
    makeActor(TAXI_4, 'TAXI', { health: 'BLOCKED', blocked: true, blockedReason: 'IMMOBILIZATION' }),
    makeActor(TAXI_5, 'TAXI', {}),
    makeActor(TAXI_6, 'TAXI', {}),
    makeActor(TAXI_7, 'TAXI', {}),
    makeActor(CIV_1, 'CIVILIAN', { health: 'AVAILABLE' }),
    makeActor(CIV_2, 'CIVILIAN', { blocked: true, blockedReason: 'TRAFFIC_BLOCK' }),
  ];
  const taxiReadModel = {
    version: '321-live-taxi-service-v1',
    tick: 120,
    vehicles: [
      { vehicleId: TAXI_1, driverKind: 'TAXI', classId: 'sedan', mode: 'AUTO', health: 'AVAILABLE', blocked: false, ride: { rideId: 'ride:r1', requestId: 'req:1', assignmentId: 'assign:1', state: 'TO_PICKUP', stage: 'PICKUP', pickupZoneId: 'zone:pickup-a', dropoffZoneId: 'zone:dropoff-a', eta: { status: 'AVAILABLE', reason: null, etaSeconds: 15, etaMin: 12, etaMax: 18, progressFraction: 0.2 } } },
      { vehicleId: TAXI_2, driverKind: 'TAXI', classId: 'compact', mode: 'MANUAL', health: 'AVAILABLE', blocked: false, ride: { rideId: 'ride:r2', requestId: 'req:2', assignmentId: 'assign:2', state: 'TO_DROPOFF', stage: 'DROPOFF', pickupZoneId: 'zone:pickup-b', dropoffZoneId: 'zone:dropoff-b', eta: { status: 'UNAVAILABLE', reason: 'SERVICE_BLOCKED', etaSeconds: null, etaMin: null, etaMax: null, progressFraction: 0.4 } } },
      { vehicleId: TAXI_3, driverKind: 'TAXI', classId: 'sedan', mode: 'AUTO', health: 'DAMAGED', blocked: false, ride: null },
      { vehicleId: TAXI_4, driverKind: 'TAXI', classId: 'compact', mode: 'AUTO', health: 'BLOCKED', blocked: true, ride: null },
      { vehicleId: TAXI_5, driverKind: 'TAXI', classId: 'sedan', mode: 'AUTO', health: 'AVAILABLE', blocked: false, ride: { rideId: 'ride:r5', requestId: 'req:5', assignmentId: 'assign:5', state: 'PICKUP', stage: 'PICKUP', pickupZoneId: 'zone:pickup-e', dropoffZoneId: 'zone:dropoff-e', eta: { status: 'ARRIVED', reason: null, etaSeconds: 0, etaMin: 0, etaMax: 0, progressFraction: 1 } } },
      { vehicleId: TAXI_6, driverKind: 'TAXI', classId: 'compact', mode: 'AUTO', health: 'AVAILABLE', blocked: false, ride: { rideId: 'ride:r6', requestId: 'req:6', assignmentId: 'assign:6', state: 'TO_PICKUP', stage: 'PICKUP', pickupZoneId: 'zone:pickup-f', dropoffZoneId: 'zone:dropoff-f', eta: { status: 'AVAILABLE', reason: null, etaSeconds: 15, etaMin: 20, etaMax: 10 } } },
      { vehicleId: TAXI_7, driverKind: 'TAXI', classId: 'sedan', mode: 'AUTO', health: 'AVAILABLE', blocked: false, ride: { rideId: 'ride:r7', requestId: 'req:7', assignmentId: 'assign:7', state: 'TO_PICKUP', stage: 'PICKUP', pickupZoneId: 'zone:pickup-g', dropoffZoneId: 'zone:dropoff-g', eta: null } },
    ],
    activeRides: [
      { rideId: 'ride:r2', taxiId: TAXI_2, state: 'TO_DROPOFF', stage: 'DROPOFF', pickupZoneId: 'zone:pickup-b', dropoffZoneId: 'zone:dropoff-b', eta: { status: 'UNAVAILABLE', reason: 'SERVICE_BLOCKED', etaSeconds: null, etaMin: null, etaMax: null, progressFraction: 0.4 } },
      { rideId: 'ride:r1', taxiId: TAXI_1, state: 'TO_PICKUP', stage: 'PICKUP', pickupZoneId: 'zone:pickup-a', dropoffZoneId: 'zone:dropoff-a', eta: { status: 'AVAILABLE', reason: null, etaSeconds: 15, etaMin: 12, etaMax: 18, progressFraction: 0.2 } },
      { rideId: 'ride:r5', taxiId: TAXI_5, state: 'PICKUP', stage: 'PICKUP', pickupZoneId: 'zone:pickup-e', dropoffZoneId: 'zone:dropoff-e', eta: { status: 'ARRIVED', reason: null, etaSeconds: 0, etaMin: 0, etaMax: 0, progressFraction: 1 } },
      { rideId: 'ride:r6', taxiId: TAXI_6, state: 'TO_PICKUP', stage: 'PICKUP', pickupZoneId: 'zone:pickup-f', dropoffZoneId: 'zone:dropoff-f', eta: { status: 'AVAILABLE', reason: null, etaSeconds: 15, etaMin: 20, etaMax: 10 } },
      { rideId: 'ride:r7', taxiId: TAXI_7, state: 'TO_PICKUP', stage: 'PICKUP', pickupZoneId: 'zone:pickup-g', dropoffZoneId: 'zone:dropoff-g', eta: null },
    ],
    passenger: null,
    revenueMinorUnits: 12345,
  };
  const taxiStats = {
    tick: 120,
    activeRides: 5,
    claims: 2,
    pendingDemand: 1,
    healthConsistent: true,
    revenueMinorUnits: 12345,
  };
  const claimsByTaxi = {
    [TAXI_1]: { assignmentId: 'assign:1', requestId: 'req:1', taxiId: TAXI_1 },
    [TAXI_5]: { assignmentId: 'assign:5', requestId: 'req:5', taxiId: TAXI_5 },
  };
  const passengerFrame = {
    phase: 'WAITING_PICKUP',
    occupancy: 0,
    passengerVisible: false,
    markerSummary: 'P',
    rideId: 'ride:r1',
    taxiId: TAXI_1,
    reset: false,
    markers: [{ markerId: 'passenger-marker:PICKUP:ride:r1', role: 'PICKUP', shortLabel: 'P', rideId: 'ride:r1', zoneId: 'zone:pickup-a', anchorId: 'service-anchor:zone:pickup-a', position: { x: 120, y: 0, z: -240 }, accessibleText: 'PICKUP marker P for ride ride:r1 at zone zone:pickup-a anchor service-anchor:zone:pickup-a' }],
    omissions: [],
  };
  return { actors, taxiReadModel, taxiStats, claimsByTaxi, passengerFrame };
}

function makeProjectionInput(fixture, overrides = {}) {
  return {
    tick: 120,
    fleetVehicles: fixture.actors,
    selectedVehicleId: TAXI_1,
    playerVehicleId: TAXI_2,
    taxiReadModel: fixture.taxiReadModel,
    taxiStats: fixture.taxiStats,
    claimsByTaxi: fixture.claimsByTaxi,
    claimsAvailable: true,
    passengerFrame: fixture.passengerFrame,
    ...overrides,
  };
}

function makeReadServiceFixture(fixture, options = {}) {
  const calls = {
    list: 0,
    readModel: 0,
    stats: 0,
    claimForTaxi: 0,
    frame: 0,
    select: [],
    takeover: [],
    returnToAuto: [],
  };
  const fleetActors = {
    selectedVehicleId: TAXI_1,
    playerVehicleId: TAXI_2,
    nextTick: 121,
    list() {
      calls.list += 1;
      return fixture.actors;
    },
    selectVehicle(vehicleId) {
      calls.select.push(vehicleId);
      return options.selectResult ? options.selectResult(vehicleId) : { ok: true, selectedVehicleId: vehicleId };
    },
    get(vehicleId) {
      return fixture.actors.find((actor) => actor.vehicleId === vehicleId) || null;
    },
  };
  const taxiService = {
    nextTick: 121,
    readModel() {
      calls.readModel += 1;
      if (options.readModelThrows) throw Object.assign(new Error('read model exploded'), { reason: 'TEST_READ_FAIL' });
      return fixture.taxiReadModel;
    },
    stats() {
      calls.stats += 1;
      return fixture.taxiStats;
    },
    claimForTaxi(vehicleId) {
      calls.claimForTaxi += 1;
      return fixture.claimsByTaxi[vehicleId] || null;
    },
    takeover(vehicleId, takeoverOptions) {
      calls.takeover.push({ vehicleId, ...takeoverOptions });
      return options.takeoverResult ? options.takeoverResult(vehicleId, takeoverOptions) : { ok: true, action: 'TAKE_MANUAL' };
    },
    returnToAuto(vehicleId, returnOptions) {
      calls.returnToAuto.push({ vehicleId, ...returnOptions });
      return options.returnToAutoResult ? options.returnToAutoResult(vehicleId, returnOptions) : { ok: true, action: 'RETURN_TO_AUTO' };
    },
  };
  const passengers = {
    frame() {
      calls.frame += 1;
      return fixture.passengerFrame;
    },
  };
  return { calls, fleetActors, taxiService, passengers };
}

/* -------------------------------------------------------------------------- */
/* Projection, filters and ETA truthfulness                                   */
/* -------------------------------------------------------------------------- */

test('fleet projection lists every actor sorted by stable ID with authoritative mode, ride, ETA, profile and health fields', () => {
  const fixture = makeFleetFixture();
  const projection = projectFleetPanel(makeProjectionInput(fixture), { filter: FLEET_FILTERS.ALL });
  assert.equal(projection.ok, true);
  assert.equal(projection.rows.length, fixture.actors.length);
  assert.equal(projection.counts.total, 9);
  assert.equal(projection.counts.taxis, 7);
  assert.equal(projection.counts.civilians, 2);
  assert.equal(projection.counts.playerSeats, 1);
  const ids = projection.rows.map((row) => row.vehicleId);
  assert.deepEqual(ids, [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.equal(new Set(ids).size, ids.length);

  const byId = new Map(projection.rows.map((row) => [row.vehicleId, row]));
  const taxi1 = byId.get(TAXI_1);
  assert.equal(taxi1.driverKind, 'TAXI');
  assert.equal(taxi1.classId, 'sedan');
  assert.equal(taxi1.controlMode, 'AUTO');
  assert.equal(taxi1.selected, true);
  assert.equal(taxi1.playerSeat, false);
  assert.equal(taxi1.keptByFilter, false);
  assert.equal(taxi1.ride.rideId, 'ride:r1');
  assert.equal(taxi1.rideState, 'TO_PICKUP');
  assert.equal(taxi1.rideStage, 'PICKUP');
  assert.equal(taxi1.pickupZoneId, 'zone:pickup-a');
  assert.equal(taxi1.dropoffZoneId, 'zone:dropoff-a');
  assert.equal(taxi1.pickupDropoffText, 'zone:pickup-a → zone:dropoff-a');
  assert.equal(taxi1.ridePhase, 'WAITING_PICKUP');
  assert.equal(taxi1.eta.state, 'AVAILABLE');
  assert.equal(taxi1.eta.reason, null);
  assert.equal(taxi1.eta.etaMin, 12);
  assert.equal(taxi1.eta.etaMax, 18);
  assert.equal(taxi1.eta.etaSeconds, 15);
  assert.match(taxi1.etaText, /12–18 s/);
  assert.equal(taxi1.eta.progressFraction, 0.2);
  assert.equal(taxi1.appliedProfileVersion, 'profile-academy-local-v1');
  assert.equal(taxi1.health, 'AVAILABLE');
  assert.equal(taxi1.healthBlockText, 'AVAILABLE');
  assert.equal(taxi1.speedMps, 4.5);
  assert.equal(taxi1.inRide, true);
  assert.equal(taxi1.filterBucket, FLEET_FILTERS.IN_RIDE);
  assert.equal(taxi1.accessibleText.includes('camera target selected'), true);
  assert.equal(taxi1.accessibleText.includes('not PLAYER seat'), true);
  assert.equal(Object.isFrozen(taxi1), true);

  const taxi2 = byId.get(TAXI_2);
  assert.equal(taxi2.controlMode, 'MANUAL');
  assert.equal(taxi2.playerSeat, true);
  assert.equal(taxi2.eta.state, 'UNAVAILABLE');
  assert.equal(taxi2.eta.reason, 'SERVICE_BLOCKED');
  assert.equal(taxi2.eta.etaMin, null);
  assert.equal(taxi2.eta.etaMax, null);
  assert.equal(taxi2.eta.etaSeconds, null);
  assert.equal(taxi2.etaText, 'unavailable (SERVICE_BLOCKED)');
  assert.equal(taxi2.etaText.includes('0 s'), false);
  // Passenger phase belongs to the primary passenger frame ride only.
  assert.equal(taxi2.ridePhase, null);

  const taxi3 = byId.get(TAXI_3);
  assert.equal(taxi3.health, 'DAMAGED');
  assert.equal(taxi3.blockReason, 'DAMAGED');
  assert.equal(taxi3.profileDisplay, 'unavailable (PROFILE_VERSION_MISSING)');
  assert.equal(taxi3.appliedProfileVersion, null);
  assert.equal(taxi3.appliedProfileMissing, true);
  assert.equal(taxi3.ride, null);
  assert.equal(taxi3.eta.state, 'NO_RIDE');
  assert.equal(taxi3.etaText, 'no active ride');
  assert.equal(taxi3.eta.etaMin, null);
  assert.equal(taxi3.filterBucket, FLEET_FILTERS.BLOCKED);

  const taxi4 = byId.get(TAXI_4);
  assert.equal(taxi4.blocked, true);
  assert.equal(taxi4.blockedReason, 'IMMOBILIZATION');
  assert.equal(taxi4.blockReason, 'IMMOBILIZATION');
  assert.equal(taxi4.healthBlockText, 'BLOCKED / IMMOBILIZATION');
  assert.equal(taxi4.filterBucket, FLEET_FILTERS.BLOCKED);

  const taxi5 = byId.get(TAXI_5);
  assert.equal(taxi5.eta.state, 'ARRIVED');
  assert.equal(taxi5.etaText, 'At passenger');
  assert.equal(taxi5.eta.etaMin, 0);
  assert.equal(taxi5.eta.etaMax, 0);
  assert.equal(taxi5.rideStage, 'PICKUP');

  const taxi6 = byId.get(TAXI_6);
  assert.equal(taxi6.eta.state, 'UNAVAILABLE');
  assert.equal(taxi6.eta.reason, 'ETA_INVALID');
  assert.equal(taxi6.eta.etaMin, null);
  assert.equal(taxi6.eta.etaMax, null);
  assert.equal(taxi6.etaText, 'unavailable (ETA_INVALID)');

  const taxi7 = byId.get(TAXI_7);
  assert.equal(taxi7.eta.state, 'UNAVAILABLE');
  assert.equal(taxi7.eta.reason, 'ETA_MISSING');
  assert.equal(taxi7.etaText, 'unavailable (ETA_MISSING)');
  assert.equal(taxi7.etaText.includes('0 s'), false);

  const civ1 = byId.get(CIV_1);
  assert.equal(civ1.healthApplicable, false);
  assert.equal(civ1.health, null);
  assert.equal(civ1.healthLabel, 'n/a (civilian)');
  assert.equal(civ1.healthBlockText, 'not tracked (civilian)');
  assert.equal(civ1.eta.state, 'NO_RIDE');
  assert.equal(civ1.etaText, 'n/a (civilian)');
  assert.equal(civ1.inRide, false);
  assert.equal(civ1.filterBucket, FLEET_FILTERS.AVAILABLE);

  const civ2 = byId.get(CIV_2);
  assert.equal(civ2.blocked, true);
  assert.equal(civ2.blockReason, 'TRAFFIC_BLOCK');
  assert.equal(civ2.healthBlockText, 'not tracked / TRAFFIC_BLOCK');
  assert.equal(civ2.filterBucket, FLEET_FILTERS.BLOCKED);

  assert.equal(projection.service.available, true);
  assert.equal(projection.service.activeRides, 5);
  assert.equal(projection.service.claims, 2);
  assert.equal(projection.service.pendingDemand, 1);
  assert.equal(projection.service.healthConsistent, true);
  assert.equal(projection.passenger.available, true);
  assert.equal(projection.passenger.phase, 'WAITING_PICKUP');
  assert.equal(projection.passenger.occupancy, 0);
  assert.equal(JSON.stringify(projection).includes('"health":"AVAILABLE","healthLabel"'), true);

  // Shuffled input yields identical order/content (stable deterministic sort).
  const shuffled = projectFleetPanel(makeProjectionInput(fixture, { fleetVehicles: [...fixture.actors].reverse() }), { filter: FLEET_FILTERS.ALL });
  assert.deepEqual(shuffled.rows, projection.rows);
});

test('filters apply before stable sorting and keep selected camera target and PLAYER seat visible without duplication', () => {
  const fixture = makeFleetFixture();
  const input = makeProjectionInput(fixture);

  const all = projectFleetPanel(input, { filter: FLEET_FILTERS.ALL });
  assert.equal(all.rows.length, 9);
  assert.equal(all.filters.find((filter) => filter.id === FLEET_FILTERS.ALL).pressed, true);

  const available = projectFleetPanel(input, { filter: FLEET_FILTERS.AVAILABLE });
  const availableIds = available.rows.map((row) => row.vehicleId);
  assert.deepEqual(availableIds, [TAXI_1, TAXI_2, CIV_1].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.equal(new Set(availableIds).size, availableIds.length);
  const kept1 = available.rows.find((row) => row.vehicleId === TAXI_1);
  const kept2 = available.rows.find((row) => row.vehicleId === TAXI_2);
  assert.equal(kept1.keptByFilter, true);
  assert.equal(kept1.matchesFilter, false);
  assert.deepEqual(kept1.keepReasons, ['CAMERA_SELECTED']);
  assert.equal(kept2.keptByFilter, true);
  assert.deepEqual(kept2.keepReasons, ['PLAYER_SEAT']);
  assert.equal(kept1.accessibleText.includes('kept by filter (CAMERA_SELECTED)'), true);
  assert.equal(available.counts.shown, 3);
  assert.equal(available.counts.keptByFilter, 2);
  assert.equal(available.counts.available, 1); // CIV_1 only; every taxi is in ride or blocked/damaged
  assert.equal(available.rows.some((row) => row.vehicleId === TAXI_3), false);

  const inRide = projectFleetPanel(input, { filter: FLEET_FILTERS.IN_RIDE });
  const inRideIds = inRide.rows.map((row) => row.vehicleId);
  assert.deepEqual(inRideIds, [TAXI_1, TAXI_2, TAXI_5, TAXI_6, TAXI_7]);
  assert.equal(inRide.rows.every((row) => row.inRide === true), true);
  assert.equal(inRide.rows.every((row) => row.keptByFilter === false), true);

  const blocked = projectFleetPanel(input, { filter: FLEET_FILTERS.BLOCKED });
  const blockedIds = blocked.rows.map((row) => row.vehicleId);
  assert.deepEqual(blockedIds, [TAXI_1, TAXI_2, TAXI_3, TAXI_4, CIV_2].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.equal(blocked.rows.filter((row) => row.vehicleId === TAXI_1).length, 1);
  assert.equal(blocked.rows.filter((row) => row.vehicleId === TAXI_2).length, 1);
  assert.equal(blocked.rows.find((row) => row.vehicleId === TAXI_1).keptByFilter, true);
  assert.equal(blocked.rows.find((row) => row.vehicleId === TAXI_2).keptByFilter, true);
  assert.equal(blocked.rows.find((row) => row.vehicleId === TAXI_4).keptByFilter, false);
  assert.equal(blocked.counts.blocked, 3); // TAXI_3 DAMAGED, TAXI_4 BLOCKED, CIV_2 blocked fact
  assert.equal(blocked.counts.keptByFilter, 2);

  // Player seat and selected target are unique even with duplicate raw rows.
  const duplicateInput = makeProjectionInput(fixture, { fleetVehicles: [...fixture.actors, fixture.actors[0], fixture.actors[1]] });
  const deduped = projectFleetPanel(duplicateInput, { filter: FLEET_FILTERS.ALL });
  assert.equal(deduped.rows.length, 9);
  assert.equal(deduped.counts.duplicatesIgnored, 2);
  assert.equal(deduped.counts.playerSeats, 1);

  // Claim-only assignment counts as in-ride even without an active ride row.
  const claimOnly = projectFleetPanel(makeProjectionInput(fixture, {
    taxiReadModel: { ...fixture.taxiReadModel, vehicles: fixture.taxiReadModel.vehicles.map((entry) => (entry.vehicleId === TAXI_3 ? { ...entry, ride: null } : entry)) },
    claimsByTaxi: { ...fixture.claimsByTaxi, [TAXI_3]: { assignmentId: 'assign:claim-only', requestId: 'req:claim-only', taxiId: TAXI_3 } },
  }), { filter: FLEET_FILTERS.IN_RIDE });
  const claimRow = claimOnly.rows.find((row) => row.vehicleId === TAXI_3);
  assert.ok(claimRow);
  assert.equal(claimRow.assigned, true);
  assert.equal(claimRow.ride, null);
  assert.equal(claimRow.inRide, true);
  assert.match(claimRow.rideText, /ASSIGNED assign:claim-only/);
});

test('projection handles missing owners with explicit reasons and refuses unknown filters without reading', () => {
  const fixture = makeFleetFixture();
  const noTaxi = projectFleetPanel({
    tick: 120,
    fleetVehicles: fixture.actors,
    taxiReadModel: null,
    taxiReadModelAvailable: false,
    taxiAvailable: false,
    taxiUnavailableReason: 'TAXI_READ_FAILED',
    claimsAvailable: false,
    passengerFrame: null,
    passengerReason: 'PASSENGER_READ_FAILED',
  }, { filter: FLEET_FILTERS.ALL });
  assert.equal(noTaxi.ok, true);
  const taxiRow = noTaxi.rows.find((row) => row.vehicleId === TAXI_1);
  assert.equal(taxiRow.ride, null);
  assert.equal(taxiRow.taxiAvailable, false);
  assert.equal(taxiRow.taxiUnavailableReason, 'TAXI_READ_FAILED');
  assert.equal(taxiRow.eta.state, 'UNAVAILABLE');
  assert.equal(taxiRow.eta.reason, 'TAXI_READ_FAILED');
  assert.equal(taxiRow.etaText, 'unavailable (TAXI_READ_FAILED)');
  assert.equal(taxiRow.rideText, 'unavailable (TAXI_READ_FAILED)');
  assert.equal(taxiRow.eta.etaMin, null);
  assert.equal(noTaxi.service.available, false);
  assert.equal(noTaxi.service.reason, 'TAXI_READ_FAILED');
  assert.equal(noTaxi.passenger.available, false);
  assert.equal(noTaxi.passenger.reason, 'PASSENGER_READ_FAILED');

  const badFilter = projectFleetPanel(makeProjectionInput(fixture), { filter: 'NOPE' });
  assert.equal(badFilter.ok, false);
  assert.equal(badFilter.code, FLEET_UI_CODES.INVALID_FILTER);
  assert.equal(badFilter.reason, FLEET_PANEL_REASONS.INVALID_FILTER);
  assert.deepEqual(badFilter.rows, []);
});

/* -------------------------------------------------------------------------- */
/* Service, closed zero reads and <=10 Hz refresh                              */
/* -------------------------------------------------------------------------- */

test('fleet UI service reads only read-only domain ports, closed panels do zero reads and open refresh stays <=10 Hz', () => {
  const fixture = makeFleetFixture();
  const { calls, fleetActors, taxiService, passengers } = makeReadServiceFixture(fixture);
  const service = createFleetUiService({
    fleetActors,
    taxiService,
    passengers,
    getTick: () => 0,
  });
  assert.equal(service.stats().listeners, 0);
  assert.equal(service.stats().stateOwned, false);
  assert.throws(() => createFleetUiService({}), /fleetActors/);

  const { host, doc, port } = makeUiHost();
  const fleetPanel = createFleetPanel({ host, service, triggerParent: doc.body });
  const panel = fleetPanel.panel;
  const trigger = panel.trigger;
  assert.ok(trigger);
  assert.equal(trigger.tagName, 'BUTTON');
  assert.equal(trigger.getAttribute('type'), 'button');
  assert.equal(trigger.id, 'fleet-trigger');
  assert.equal(trigger.textContent, 'Fleet/Rides');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  // Closed panel: zero reads/renders and zero domain port access.
  const closed = panel.refresh(0);
  assert.equal(closed.code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(closed.reads, 0);
  assert.equal(host.update(0).code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(service.stats().reads, 0);
  assert.equal(calls.list, 0);
  assert.equal(calls.readModel, 0);
  assert.equal(calls.stats, 0);
  assert.equal(calls.claimForTaxi, 0);
  assert.equal(calls.frame, 0);
  assert.equal(panel.isOpen, false);
  assert.equal(doc.globalListenerAdds, 0);

  // Open reads once and renders the authoritative list.
  const opened = panel.open({ tick: 0 });
  assert.equal(opened.ok, true);
  assert.equal(panel.isOpen, true);
  assert.equal(port.paused, true);
  assert.equal(service.stats().reads, 1);
  assert.equal(calls.list, 1);
  assert.equal(calls.readModel, 1);
  assert.equal(calls.stats, 1);
  assert.equal(calls.claimForTaxi, 7);
  assert.equal(calls.frame, 1);
  assert.equal(fleetPanel.stats().renders, 1);
  assert.equal(collectElements(panel.dialog, (node) => node.getAttribute('data-fleet-row')).length, 9);

  // Drive host updates at fixed 120 Hz ticks: reads are throttled to >=12 ticks.
  const readTicks = [];
  let previousReads = service.stats().reads;
  for (let tick = 1; tick <= 120; tick += 1) {
    const outcome = host.update(tick);
    const reads = service.stats().reads;
    if (reads > previousReads) {
      readTicks.push(tick);
      previousReads = reads;
      assert.equal(outcome.code, PANEL_REFRESH_CODES.REFRESHED);
      assert.equal(outcome.reads, 1);
    } else {
      assert.equal(outcome.code, PANEL_REFRESH_CODES.SKIPPED_THROTTLED);
      assert.equal(outcome.reads, 0);
      assert.equal(outcome.renders, 0);
    }
  }
  assert.deepEqual(readTicks.slice(0, 9), [12, 24, 36, 48, 60, 72, 84, 96, 108]);
  for (let index = 1; index < readTicks.length; index += 1) {
    assert.ok(readTicks[index] - readTicks[index - 1] >= FLEET_UI_REFRESH_TICKS);
  }
  assert.ok(service.stats().reads <= 1 + Math.floor(120 / FLEET_UI_REFRESH_TICKS));
  assert.ok(panel.stats().skippedThrottled > 0);
  assert.equal(panel.stats().globalListeners, 0);
  assert.equal(service.stats().portCalls.select, 0);
  assert.equal(service.stats().portCalls.takeover, 0);
  assert.equal(service.stats().portCalls.returnToAuto, 0);
  assert.equal(doc.globalListenerAdds, 0);

  // Closing stops reads again; no global listeners were added.
  panel.close(PANEL_CLOSE_REASONS.ESCAPE);
  const readsAtClose = service.stats().reads;
  for (let tick = 121; tick <= 180; tick += 1) host.update(tick);
  assert.equal(service.stats().reads, readsAtClose);
  assert.equal(panel.stats().renders, 11);
  assert.equal(doc.globalListenerAdds, 0);
});

test('fleet UI service reports read failures explicitly and never fabricates rows or values', () => {
  const fixture = makeFleetFixture();
  const { fleetActors, taxiService, passengers } = makeReadServiceFixture(fixture, { readModelThrows: true });
  const service = createFleetUiService({ fleetActors, taxiService, passengers, getTick: () => 10 });
  const projection = service.read({ filter: FLEET_FILTERS.ALL });
  assert.equal(projection.ok, true);
  assert.equal(projection.service.available, true);
  assert.equal(projection.service.readAvailable, false);
  assert.equal(projection.service.unavailableReason, 'TEST_READ_FAIL');
  const row = projection.rows.find((entry) => entry.vehicleId === TAXI_1);
  assert.equal(row.ride, null);
  assert.equal(row.eta.state, 'UNAVAILABLE');
  assert.equal(row.eta.reason, 'TEST_READ_FAIL');
  assert.equal(row.etaText, 'unavailable (TEST_READ_FAIL)');
  assert.equal(row.eta.etaSeconds, null);

  const invalidFilter = service.read({ filter: 'BOGUS' });
  assert.equal(invalidFilter.ok, false);
  assert.equal(invalidFilter.code, FLEET_UI_CODES.INVALID_FILTER);
  assert.equal(service.stats().reads, 1);
  assert.equal(service.stats().invalidFilters, 1);

  const throwingFleet = { list() { throw Object.assign(new Error('fleet unavailable'), { reason: 'FLEET_LIST_FAILED' }); } };
  const failing = createFleetUiService({ fleetActors: throwingFleet, getTick: () => 5 });
  const failed = failing.read({ filter: FLEET_FILTERS.ALL });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, FLEET_UI_CODES.READ_FAILED);
  assert.equal(failed.reason, 'FLEET_LIST_FAILED');
  assert.deepEqual(failed.rows, []);
  assert.equal(failing.stats().errors, 1);
});

/* -------------------------------------------------------------------------- */
/* Selection, takeover/release ports, refusals and closing behavior            */
/* -------------------------------------------------------------------------- */

function makeIntentFixture() {
  const fixture = makeFleetFixture();
  const { calls, fleetActors, taxiService, passengers } = makeReadServiceFixture(fixture);
  fleetActors.selectedVehicleId = null;
  fleetActors.playerVehicleId = null;
  const domain = {
    selectedVehicleId: null,
    modes: new Map(fixture.actors.map((actor) => [actor.vehicleId, actor.controlMode])),
    calls: [],
  };
  const ports = {
    selectVehicle(vehicleId) {
      domain.calls.push({ port: 'select', vehicleId });
      const actor = fixture.actors.find((entry) => entry.vehicleId === vehicleId);
      if (!actor) return { ok: false, reason: 'UNKNOWN_VEHICLE', vehicleId };
      domain.selectedVehicleId = actor.vehicleId;
      fleetActors.selectedVehicleId = actor.vehicleId;
      return { ok: true, selectedVehicleId: actor.vehicleId };
    },
    takeover(vehicleId, mode) {
      domain.calls.push({ port: 'takeover', vehicleId, mode });
      const actor = fixture.actors.find((entry) => entry.vehicleId === vehicleId);
      if (!actor) return { ok: false, reason: 'UNKNOWN_TAXI', vehicleId };
      if (actor.driverKind !== 'TAXI') return { ok: false, reason: 'NOT_TAXI', vehicleId };
      if (mode !== 'MANUAL' && mode !== 'LEARNING') return { ok: false, reason: 'INVALID_INPUT', vehicleId };
      if (domain.modes.get(vehicleId) !== 'AUTO') return { ok: false, reason: 'MODE_CHANGE_INVALID', vehicleId };
      domain.modes.set(vehicleId, mode);
      return { ok: true, action: mode === 'LEARNING' ? 'REQUEST_LEARNING' : 'TAKE_MANUAL', vehicleId, mode };
    },
    returnToAuto(vehicleId) {
      domain.calls.push({ port: 'returnToAuto', vehicleId });
      const actor = fixture.actors.find((entry) => entry.vehicleId === vehicleId);
      if (!actor) return { ok: false, reason: 'UNKNOWN_TAXI', vehicleId };
      if (actor.driverKind !== 'TAXI') return { ok: false, reason: 'NOT_TAXI', vehicleId };
      if (domain.modes.get(vehicleId) === 'AUTO') return { ok: false, reason: 'NOT_PLAYER_DRIVEN', vehicleId };
      domain.modes.set(vehicleId, 'AUTO');
      return { ok: true, action: 'RETURN_TO_AUTO', vehicleId };
    },
  };
  const service = createFleetUiService({ fleetActors, taxiService, passengers, ports, getTick: () => 40 });
  return { fixture, domain, ports, calls, fleetActors, taxiService, passengers, service };
}

test('selection, takeover and release travel only through domain ports, show real refusals and close only on accepted actions', () => {
  const { fixture, domain, service } = makeIntentFixture();
  const { host, doc, port } = makeUiHost();
  const fleetPanel = createFleetPanel({ host, service, triggerParent: doc.body });
  const panel = fleetPanel.panel;
  panel.open({ tick: 0 });
  assert.equal(panel.isOpen, true);

  // Insufficient payloads are refused before calling any port.
  const missingVehicle = panel.sendIntent('select', { vehicleId: '' });
  assert.equal(missingVehicle.ok, false);
  assert.equal(missingVehicle.code, FLEET_UI_CODES.REFUSED);
  assert.equal(missingVehicle.reason, FLEET_PANEL_REASONS.INVALID_VEHICLE_ID);
  assert.equal(domain.calls.length, 0);
  assert.equal(collectText(panel.status).includes('REFUSED'), true);
  assert.equal(collectText(panel.status).includes('INVALID_VEHICLE_ID'), true);
  assert.equal(panel.isOpen, true);

  const invalidMode = service.takeover(TAXI_1, 'AUTO');
  assert.equal(invalidMode.ok, false);
  assert.equal(invalidMode.reason, FLEET_PANEL_REASONS.INVALID_MODE);
  assert.equal(domain.calls.length, 0);

  // Nonexistent vehicle: real closed code from port, panel stays open.
  const unknownSelect = panel.sendIntent('select', { vehicleId: 'vehicle:missing' });
  assert.equal(unknownSelect.ok, false);
  assert.equal(unknownSelect.reason, 'UNKNOWN_VEHICLE');
  assert.equal(domain.calls.length, 1);
  assert.equal(domain.selectedVehicleId, null);
  assert.equal(collectText(panel.status).includes('UNKNOWN_VEHICLE'), true);
  assert.equal(panel.isOpen, true);

  const unknownTakeover = panel.sendIntent('takeover', { vehicleId: 'vehicle:missing', mode: 'MANUAL' });
  assert.equal(unknownTakeover.ok, false);
  assert.equal(unknownTakeover.reason, 'UNKNOWN_TAXI');
  assert.equal(collectText(panel.status).includes('UNKNOWN_TAXI'), true);
  assert.equal(panel.isOpen, true);

  // Selecting via the native row button changes only the camera target.
  const beforeMode = domain.modes.get(TAXI_1);
  const rowButton = findButton(panel.dialog, 'data-fleet-select', TAXI_1);
  assert.ok(rowButton);
  assert.equal(rowButton.getAttribute('aria-pressed'), 'false');
  rowButton.click();
  assert.equal(domain.selectedVehicleId, TAXI_1);
  assert.equal(domain.modes.get(TAXI_1), beforeMode);
  assert.equal(panel.isOpen, true);
  assert.equal(domain.calls[domain.calls.length - 1].port, 'select');
  assert.equal(domain.calls[domain.calls.length - 1].vehicleId, TAXI_1);
  assert.equal(collectText(panel.status).includes('ACCEPTED'), true);
  const selectedRow = findButton(panel.dialog, 'data-fleet-select', TAXI_1);
  assert.equal(selectedRow.getAttribute('aria-pressed'), 'true');
  assert.equal(collectText(panel.dialog).includes('camera selected'), true);

  // Civilian takeover is refused by the real domain boundary and keeps the panel open.
  const civilianTakeManual = collectElements(panel.dialog, (node) => node.tagName === 'BUTTON'
    && node.getAttribute('data-fleet-action') === 'take-manual'
    && node.getAttribute('data-vehicle-id') === CIV_1)[0];
  assert.ok(civilianTakeManual);
  civilianTakeManual.click();
  assert.equal(domain.modes.get(CIV_1), 'AUTO');
  assert.equal(panel.isOpen, true);
  assert.equal(collectText(panel.status).includes('REFUSED [NOT_TAXI]'), true);
  assert.equal(panel.lastCloseReason, null);

  // Return-to-auto on an AUTO taxi returns the real NOT_PLAYER_DRIVEN refusal.
  const returnButton = collectElements(panel.dialog, (node) => node.tagName === 'BUTTON'
    && node.getAttribute('data-fleet-action') === 'return-to-auto'
    && node.getAttribute('data-vehicle-id') === TAXI_1)[0];
  assert.ok(returnButton);
  returnButton.click();
  assert.equal(panel.isOpen, true);
  assert.equal(collectText(panel.status).includes('REFUSED [NOT_PLAYER_DRIVEN]'), true);
  assert.equal(domain.modes.get(TAXI_1), 'AUTO');

  // Accepted manual takeover closes the panel with ACCEPTED_INTENT and
  // restores pause/focus so the command can apply on the next simulation tick.
  const takeManual = collectElements(panel.dialog, (node) => node.tagName === 'BUTTON'
    && node.getAttribute('data-fleet-action') === 'take-manual'
    && node.getAttribute('data-vehicle-id') === TAXI_1)[0];
  assert.ok(takeManual);
  takeManual.click();
  assert.equal(domain.modes.get(TAXI_1), 'MANUAL');
  assert.equal(panel.isOpen, false);
  assert.equal(panel.lastCloseReason, PANEL_CLOSE_REASONS.ACCEPTED_INTENT);
  assert.equal(port.paused, false);
  assert.equal(doc.activeElement === panel.trigger, true);
  assert.equal(service.stats().portCalls.takeover >= 2, true);
  assert.equal(fixture.actors.find((actor) => actor.vehicleId === TAXI_1).controlMode, 'AUTO');

  // Reopen: accepted return-to-auto closes and shows the domain transition.
  panel.open({ tick: 12 });
  const returnToAuto = collectElements(panel.dialog, (node) => node.tagName === 'BUTTON'
    && node.getAttribute('data-fleet-action') === 'return-to-auto'
    && node.getAttribute('data-vehicle-id') === TAXI_1)[0];
  assert.ok(returnToAuto);
  returnToAuto.click();
  assert.equal(domain.modes.get(TAXI_1), 'AUTO');
  assert.equal(panel.isOpen, false);
  assert.equal(panel.lastCloseReason, PANEL_CLOSE_REASONS.ACCEPTED_INTENT);
  assert.equal(service.stats().portCalls.returnToAuto, 2); // refusal + accepted both called the port

  // Reopen: accepted learning takeover closes and preserves the domain action.
  panel.open({ tick: 24 });
  const requestLearning = collectElements(panel.dialog, (node) => node.tagName === 'BUTTON'
    && node.getAttribute('data-fleet-action') === 'request-learning'
    && node.getAttribute('data-vehicle-id') === TAXI_1)[0];
  assert.ok(requestLearning);
  requestLearning.click();
  assert.equal(domain.modes.get(TAXI_1), 'LEARNING');
  assert.equal(panel.isOpen, false);
  assert.equal(panel.lastCloseReason, PANEL_CLOSE_REASONS.ACCEPTED_INTENT);
  assert.equal(domain.calls.filter((call) => call.port === 'select').length, 2);
  assert.equal(domain.calls.filter((call) => call.port === 'takeover').length, 4);
  assert.equal(service.stats().intents > 0, true);
  assert.equal(service.stats().refusals > 0, true);
  assert.equal(service.stats().listeners, 0);
  assert.equal(doc.globalListenerAdds, 0);
});

test('default service ports call fleet selection and taxi takeover/returnToAuto with authoritative nextTick', () => {
  const fixture = makeFleetFixture();
  const { calls, fleetActors, taxiService, passengers } = makeReadServiceFixture(fixture, {
    takeoverResult: () => ({ ok: false, reason: 'TAKEOVER_REFUSED' }),
    returnToAutoResult: () => ({ ok: true, action: 'RETURN_TO_AUTO' }),
  });
  const service = createFleetUiService({ fleetActors, taxiService, passengers, getTick: () => 50 });
  const selected = service.select({ vehicleId: TAXI_3 });
  assert.equal(selected.ok, true);
  assert.equal(selected.selectedVehicleId, TAXI_3);
  assert.deepEqual(calls.select, [TAXI_3]);

  const takeover = service.takeover({ vehicleId: TAXI_4, mode: 'MANUAL' });
  assert.equal(takeover.ok, false);
  assert.equal(takeover.code, FLEET_UI_CODES.REFUSED);
  assert.equal(takeover.reason, 'TAKEOVER_REFUSED');
  assert.deepEqual(calls.takeover, [{ vehicleId: TAXI_4, mode: 'MANUAL', tick: 121 }]);

  const returned = service.returnToAuto(TAXI_2);
  assert.equal(returned.ok, true);
  assert.equal(returned.code, FLEET_UI_CODES.ACCEPTED);
  assert.equal(returned.domainAction, 'RETURN_TO_AUTO');
  assert.deepEqual(calls.returnToAuto, [{ vehicleId: TAXI_2, tick: 121 }]);

  // Exceptions from ports become closed refusals, never crashes.
  const throwingPorts = createFleetUiService({
    fleetActors,
    taxiService,
    passengers,
    ports: {
      selectVehicle() { throw Object.assign(new Error('select exploded'), { reason: 'STALE_INCARNATION' }); },
      takeover() { throw new Error('takeover exploded'); },
      returnToAuto() { return { ok: 'yes' }; },
    },
  });
  assert.equal(throwingPorts.select(TAXI_1).reason, 'STALE_INCARNATION');
  assert.equal(throwingPorts.takeover(TAXI_1, 'MANUAL').reason, FLEET_PANEL_REASONS.TAKEOVER_THREW);
  assert.equal(throwingPorts.returnToAuto(TAXI_1).reason, FLEET_PANEL_REASONS.PORT_INVALID);
});

/* -------------------------------------------------------------------------- */
/* Accessibility, focus trap, Escape and filter changes                       */
/* -------------------------------------------------------------------------- */

test('fleet panel is one accessible dialog with focus trap, Escape restore, native controls and kept-by-filter rendering', () => {
  const fixture = makeFleetFixture();
  const { fleetActors, taxiService, passengers } = makeReadServiceFixture(fixture);
  const service = createFleetUiService({ fleetActors, taxiService, passengers, getTick: () => 0 });
  const { doc, host, port } = makeUiHost();
  const fleetPanel = createFleetPanel({ host, service, triggerParent: doc.body });
  const panel = fleetPanel.panel;
  const trigger = panel.trigger;
  trigger.focus();
  assert.equal(doc.activeElement === trigger, true);

  trigger.click();
  assert.equal(panel.isOpen, true);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(panel.dialog.getAttribute('role'), 'dialog');
  assert.equal(panel.dialog.getAttribute('aria-modal'), 'true');
  assert.equal(panel.dialog.getAttribute('aria-labelledby'), panel.dialog.id.replace(/-dialog$/, '-title'));
  assert.equal(panel.dialog.getAttribute('aria-describedby'), panel.dialog.id.replace(/-dialog$/, '-desc'));
  assert.equal(isAncestor(panel.dialog, doc.activeElement), true);
  assert.equal(host.stats().activePanelId, 'fleet');
  assert.equal(port.calls.some((call) => call.type === 'suspend'), true);

  const dialogButtons = collectElements(panel.dialog, (node) => node.tagName === 'BUTTON');
  assert.ok(dialogButtons.length > 20);
  assert.equal(dialogButtons.every((button) => button.getAttribute('type') === 'button'), true);
  const filterButtons = collectElements(panel.dialog, (node) => node.getAttribute('data-fleet-filter'));
  assert.equal(filterButtons.length, 4);
  assert.deepEqual(filterButtons.map((button) => button.getAttribute('data-fleet-filter')), ['ALL', 'AVAILABLE', 'IN_RIDE', 'BLOCKED']);
  assert.equal(filterButtons[0].getAttribute('aria-pressed'), 'true');
  assert.equal(filterButtons.every((button) => button.getAttribute('aria-pressed') !== null), true);
  const table = collectElements(panel.dialog, (node) => node.tagName === 'TABLE')[0];
  assert.ok(table);
  const caption = collectElements(table, (node) => node.tagName === 'CAPTION')[0];
  assert.match(caption.textContent, /sorted by stable vehicleId/);
  const headers = collectElements(table, (node) => node.tagName === 'TH');
  assert.ok(headers.length >= 9);
  assert.equal(headers.slice(0, 9).every((th) => th.getAttribute('scope') === 'col'), true);

  // Row buttons carry a full accessible description and stable identity attributes.
  const rowButtons = collectElements(panel.dialog, (node) => node.getAttribute('data-fleet-row'));
  assert.equal(rowButtons.length, 9);
  const rowLabels = rowButtons.map((button) => button.getAttribute('aria-label'));
  assert.equal(rowLabels.every((label) => typeof label === 'string' && label.includes('mode ')), true);
  const taxi1Button = rowButtons.find((button) => button.getAttribute('data-fleet-row') === TAXI_1);
  assert.match(taxi1Button.getAttribute('aria-label'), /vehicle:shuto:live:TAXI:0001/);
  assert.match(taxi1Button.getAttribute('aria-label'), /TAXI sedan/);
  assert.match(taxi1Button.getAttribute('aria-label'), /ETA 12–18 s/);
  assert.match(taxi1Button.getAttribute('aria-label'), /profile profile-academy-local-v1/);
  assert.match(taxi1Button.getAttribute('aria-label'), /camera target selected/);
  assert.match(taxi1Button.getAttribute('aria-label'), /not PLAYER seat/);
  assert.equal(taxi1Button.getAttribute('aria-pressed'), 'true');
  const civButton = rowButtons.find((button) => button.getAttribute('data-fleet-row') === CIV_1);
  assert.match(civButton.getAttribute('aria-label'), /not tracked \(civilian\)/);
  assert.match(civButton.getAttribute('aria-label'), /ETA n\/a \(civilian\)/);

  // Tab and Shift+Tab stay trapped inside the dialog.
  for (let step = 0; step < dialogButtons.length * 2; step += 1) {
    host.handleKey('Tab', { shiftKey: false });
    assert.equal(isAncestor(panel.dialog, doc.activeElement), true, `Tab step ${step} escaped the dialog`);
    assert.notEqual(doc.activeElement, doc.body);
  }
  for (let step = 0; step < dialogButtons.length * 2; step += 1) {
    host.handleKey('Tab', { shiftKey: true });
    assert.equal(isAncestor(panel.dialog, doc.activeElement), true, `Shift+Tab step ${step} escaped the dialog`);
  }

  // Filter change is local view state: rows update, kept rows remain, panel stays open.
  const blockedFilter = collectElements(panel.dialog, (node) => node.getAttribute('data-fleet-filter') === 'BLOCKED')[0];
  blockedFilter.click();
  assert.equal(fleetPanel.filter, FLEET_FILTERS.BLOCKED);
  assert.equal(panel.isOpen, true);
  const blockedButtons = collectElements(panel.dialog, (node) => node.getAttribute('data-fleet-filter') === 'BLOCKED');
  assert.equal(blockedButtons[0].getAttribute('aria-pressed'), 'true');
  const visibleRows = collectElements(panel.dialog, (node) => node.tagName === 'TR' && node.getAttribute('data-vehicle-id'));
  assert.equal(visibleRows.length, 5);
  assert.equal(visibleRows.filter((row) => row.getAttribute('data-vehicle-id') === TAXI_1).length, 1);
  assert.equal(visibleRows.find((row) => row.getAttribute('data-vehicle-id') === TAXI_1).getAttribute('data-kept-by-filter'), 'true');
  assert.match(collectText(panel.dialog), /kept by filter \(CAMERA_SELECTED\)/);
  assert.match(collectText(panel.dialog), /kept by filter \(PLAYER_SEAT\)/);
  const rowOrder = visibleRows.map((row) => row.getAttribute('data-vehicle-id'));
  assert.deepEqual(rowOrder, [...rowOrder].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

  // Escape goes through the host pause-focus port and restores trigger focus/pause.
  host.handleKey('Escape', {});
  assert.equal(panel.isOpen, false);
  assert.equal(panel.lastCloseReason, PANEL_CLOSE_REASONS.ESCAPE);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(port.paused, false);
  assert.equal(doc.activeElement === trigger, true);
  assert.equal(port.calls.some((call) => call.type === 'escape'), true);
  assert.equal(panel.stats().globalListeners, 0);
  assert.equal(doc.globalListenerAdds, 0);
});

/* -------------------------------------------------------------------------- */
/* HUD projection and marker layer                                            */
/* -------------------------------------------------------------------------- */

test('HUD projection exposes authoritative mode, ride, ETA unavailable reasons, passenger and service status without invented zeros', () => {
  const fixture = makeFleetFixture();
  const etaAvailable = normalizeEtaForHud({ status: 'AVAILABLE', reason: null, etaSeconds: 15, etaMin: 12, etaMax: 18, progressFraction: 0.25 }, { stage: 'PICKUP' });
  assert.equal(etaAvailable.state, 'AVAILABLE');
  assert.equal(etaAvailable.etaMin, 12);
  assert.equal(etaAvailable.etaMax, 18);
  assert.equal(etaAvailable.etaText, '12–18 s (nominal 15 s)');
  assert.equal(etaAvailable.progressText, '25%');

  const etaBlocked = normalizeEtaForHud({ status: 'UNAVAILABLE', reason: 'SERVICE_BLOCKED', etaSeconds: 0, etaMin: 0, etaMax: 0 }, { stage: 'DROPOFF' });
  assert.equal(etaBlocked.state, 'UNAVAILABLE');
  assert.equal(etaBlocked.reason, 'SERVICE_BLOCKED');
  assert.equal(etaBlocked.etaSeconds, null);
  assert.equal(etaBlocked.etaMin, null);
  assert.equal(etaBlocked.etaMax, null);
  assert.equal(etaBlocked.etaText, 'unavailable (SERVICE_BLOCKED)');
  assert.equal(etaBlocked.etaText.includes('0 s'), false);

  const etaMissing = normalizeEtaForHud(null, { stage: 'PICKUP' });
  assert.equal(etaMissing.reason, TAXI_HUD_REASONS.ETA_MISSING);
  assert.equal(etaMissing.etaText, 'unavailable (ETA_MISSING)');
  const etaArrivedPickup = normalizeEtaForHud({ status: 'ARRIVED', reason: null }, { stage: 'PICKUP' });
  assert.equal(etaArrivedPickup.etaText, 'At passenger');
  const etaArrivedDropoff = normalizeEtaForHud({ status: 'ARRIVED', reason: null }, { stage: 'DROPOFF' });
  assert.equal(etaArrivedDropoff.etaText, 'At destination');
  const etaInvalid = normalizeEtaForHud({ status: 'AVAILABLE', etaSeconds: 1, etaMin: 9, etaMax: 2 }, { stage: 'PICKUP' });
  assert.equal(etaInvalid.reason, TAXI_HUD_REASONS.ETA_INVALID);
  assert.equal(etaInvalid.etaMin, null);

  const hud = projectTaxiHud({
    tick: 120,
    fleetVehicles: fixture.actors,
    selectedVehicleId: TAXI_1,
    playerVehicleId: TAXI_2,
    modeSeat: { vehicleId: 'vehicle:hero:0', mode: 'AUTO' },
    taxiReadModel: fixture.taxiReadModel,
    taxiStats: fixture.taxiStats,
    passengerFrame: {
      ...fixture.passengerFrame,
      phase: 'ONBOARD',
      occupancy: 1,
      passengerVisible: true,
      markerSummary: 'D',
      rideId: 'ride:r2',
      taxiId: TAXI_2,
      markers: [{ markerId: 'passenger-marker:DROPOFF:ride:r2', role: 'DROPOFF', shortLabel: 'D', rideId: 'ride:r2', zoneId: 'zone:dropoff-b', anchorId: 'service-anchor:zone:dropoff-b', position: { x: -120, y: 0, z: 240 }, accessibleText: 'DROPOFF marker D for ride ride:r2 at zone zone:dropoff-b anchor service-anchor:zone:dropoff-b' }],
      omissions: [],
    },
  });
  assert.equal(hud.ok, true);
  assert.equal(hud.mode, 'MANUAL');
  assert.equal(hud.modeSource, 'FLEET_ACTOR');
  assert.equal(hud.seatKind, 'FLEET_TAXI');
  assert.equal(hud.seatVehicleId, TAXI_2);
  assert.equal(hud.modeText, 'MODE MANUAL');
  assert.equal(hud.ride.rideId, 'ride:r2');
  assert.equal(hud.ride.state, 'TO_DROPOFF');
  assert.equal(hud.ride.stage, 'DROPOFF');
  assert.equal(hud.ride.pickupZoneId, 'zone:pickup-b');
  assert.equal(hud.ride.dropoffZoneId, 'zone:dropoff-b');
  assert.equal(hud.eta.state, 'UNAVAILABLE');
  assert.equal(hud.eta.reason, 'SERVICE_BLOCKED');
  assert.equal(hud.eta.etaMin, null);
  assert.equal(hud.eta.etaMax, null);
  assert.equal(hud.etaText, 'ETA unavailable (SERVICE_BLOCKED)');
  assert.equal(hud.passenger.available, true);
  assert.equal(hud.passenger.phase, 'ONBOARD');
  assert.equal(hud.passenger.occupancy, 1);
  assert.equal(hud.passenger.markerSummary, 'D');
  assert.equal(hud.service.available, true);
  assert.equal(hud.service.activeRides, 5);
  assert.equal(hud.service.claims, 2);
  assert.equal(hud.service.pendingDemand, 1);
  assert.equal(hud.service.healthConsistent, true);
  assert.match(hud.serviceText, /active rides 5/);
  assert.match(hud.serviceText, /claims 2/);
  assert.match(hud.rideText, /PICKUP zone:pickup-b → DROPOFF zone:dropoff-b/);
  assert.match(hud.passengerText, /PASSENGER ONBOARD · OCC 1 · \[D\]/);
  assert.equal(hud.accessibleText.includes('MODE MANUAL'), true);
  assert.equal(hud.accessibleText.includes('ETA unavailable (SERVICE_BLOCKED)'), true);
  assert.equal(hud.accessibleText.includes('0 s'), false);
  assert.equal(hud.markers.vehicleMarkerCount, 9);
  assert.equal(hud.markers.passengerMarkerCount, 1);
  assert.equal(hud.markers.markers.some((marker) => marker.kind === 'PASSENGER' && marker.shortLabel === 'D' && marker.x === -120 && marker.z === 240), true);
  const activeTaxiMarker = hud.markers.markers.find((marker) => marker.vehicleId === TAXI_2);
  assert.equal(activeTaxiMarker.playerSeat, true);
  assert.equal(activeTaxiMarker.activeRideTaxi, true);

  // No active ride: explicit NO_RIDE, no fabricated zero ETA.
  const idle = projectTaxiHud({
    tick: 20,
    fleetVehicles: fixture.actors,
    selectedVehicleId: null,
    playerVehicleId: null,
    modeSeat: { vehicleId: 'vehicle:hero:0', mode: 'AUTO' },
    taxiReadModel: { ...fixture.taxiReadModel, activeRides: [], vehicles: fixture.taxiReadModel.vehicles.map((entry) => ({ ...entry, ride: null })) },
    taxiStats: { ...fixture.taxiStats, activeRides: 0 },
    passengerFrame: { phase: 'NONE', occupancy: 0, passengerVisible: false, markerSummary: '', rideId: null, taxiId: null, reset: false, markers: [], omissions: [] },
  });
  assert.equal(idle.mode, 'AUTO');
  assert.equal(idle.modeSource, 'CONTROL_AUTHORITY');
  assert.equal(idle.ride, null);
  assert.equal(idle.eta.state, 'NO_RIDE');
  assert.equal(idle.etaText, 'ETA: no active ride');
  assert.equal(idle.eta.etaMin, null);
  assert.equal(idle.passenger.phase, 'NONE');
  assert.equal(idle.passenger.occupancy, 0);
  assert.equal(idle.rideText, 'NO ACTIVE RIDE');
  assert.equal(idle.accessibleText.includes('0 s'), false);

  // Missing taxi/passenger owners produce explicit unavailable reasons.
  const missing = projectTaxiHud({
    tick: 21,
    fleetVehicles: fixture.actors,
    selectedVehicleId: null,
    playerVehicleId: null,
    modeSeat: { vehicleId: 'vehicle:hero:0', mode: 'LEARNING' },
    taxiReadModel: null,
    taxiStats: null,
    passengerFrame: null,
  });
  assert.equal(missing.mode, 'LEARNING');
  assert.equal(missing.service.available, false);
  assert.equal(missing.service.reason, TAXI_HUD_REASONS.TAXI_SERVICE_UNAVAILABLE);
  assert.equal(missing.service.activeRides, null);
  assert.equal(missing.passenger.available, false);
  assert.equal(missing.passenger.reason, TAXI_HUD_REASONS.PASSENGER_MODEL_UNAVAILABLE);
  assert.equal(missing.passenger.phase, null);
  assert.equal(missing.passenger.occupancy, null);
  assert.match(missing.passengerText, /PASSENGER unavailable \(PASSENGER_MODEL_UNAVAILABLE\)/);
  assert.match(missing.serviceText, /unavailable \(TAXI_SERVICE_UNAVAILABLE\)/);
  assert.equal(missing.ride, null);
  assert.equal(missing.eta.state, 'NO_RIDE');
});

test('taxi HUD service throttles reads to <=10 Hz, reports failures explicitly and adds no listeners', () => {
  const fixture = makeFleetFixture();
  const { calls, fleetActors, taxiService, passengers } = makeReadServiceFixture(fixture);
  let clock = 0;
  const modes = { seat: { vehicleId: 'vehicle:hero:0', mode: 'AUTO' } };
  const service = createTaxiHudService({
    fleetActors,
    taxiService,
    passengers,
    modes,
    getTick: () => clock,
  });
  let previousFresh = 0;
  for (let tick = 0; tick <= 120; tick += 1) {
    clock = tick;
    const projection = service.readForHud();
    assert.equal(projection.ok, true);
    const stats = service.stats();
    if (stats.reads > previousFresh) {
      assert.equal(tick % TAXI_HUD_REFRESH_TICKS, 0);
      previousFresh = stats.reads;
    }
  }
  assert.equal(service.stats().reads, 11); // ticks 0,12,...,120 = 11 reads in 121 tick calls
  assert.equal(service.stats().freshReads, 11);
  assert.equal(service.stats().hudReads, 121);
  assert.equal(service.stats().throttled, 110);
  assert.equal(service.stats().listeners, 0);
  assert.equal(service.stats().stateOwned, false);
  assert.equal(calls.list, 11);
  assert.equal(calls.readModel, 11);
  assert.equal(calls.frame, 11);

  // Rewind/reset tick forces a fresh read rather than serving stale data.
  clock = 0;
  service.readForHud();
  assert.equal(service.stats().reads, 12);

  // Explicit read failure yields an unavailable projection with a closed reason.
  const failing = createTaxiHudService({
    getFleetActors: () => ({ list() { throw Object.assign(new Error('fleet read failed'), { reason: 'FLEET_READ_FAIL' }); } }),
    getTaxiService: () => null,
    getPassengers: () => null,
    getModes: () => null,
    getTick: () => 5,
  });
  const failed = failing.read();
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'READ_FAILED');
  assert.equal(failed.reason, 'FLEET_READ_FAIL');
  assert.equal(failed.mode, null);
  assert.equal(failed.eta.etaMin, null);
  assert.equal(failed.service.available, false);
  assert.equal(failing.stats().errors, 1);
  assert.equal(failing.stats().lastFailure.reason, 'FLEET_READ_FAIL');
});

test('marker layer uses real actor and anchor positions with stable IDs, omissions and deterministic capacity cap', () => {
  const fixture = makeFleetFixture();
  const passengerFrame = {
    taxiId: TAXI_1,
    markers: [
      { markerId: 'passenger-marker:PICKUP:ride:r1', role: 'PICKUP', shortLabel: 'P', rideId: 'ride:r1', zoneId: 'zone:pickup-a', anchorId: 'anchor:a', position: { x: 120, y: 0, z: -240 }, accessibleText: 'PICKUP marker P' },
      { markerId: 'passenger-marker:BROKEN:ride:r1', role: 'DROPOFF', shortLabel: 'D', rideId: 'ride:r1', zoneId: 'zone:dropoff-a', anchorId: 'anchor:b', position: { x: 'bad', y: 0, z: 0 } },
    ],
    omissions: [{ markerId: 'passenger-marker:OMITTED:ride:r1', role: 'PASSENGER', shortLabel: 'S', zoneId: 'zone:missing', reason: 'ANCHOR_MISSING', rideId: 'ride:r1' }],
  };
  const layer = projectFleetMarkerLayer({
    fleetVehicles: [...fixture.actors, { ...fixture.actors[0], x: 999 }],
    selectedVehicleId: TAXI_1,
    playerVehicleId: TAXI_2,
    activeRideTaxiId: TAXI_1,
    passengerFrame,
  });
  assert.equal(layer.vehicleMarkerCount, 9);
  assert.equal(layer.passengerMarkerCount, 1);
  assert.equal(layer.markerCount, 10);
  assert.equal(layer.omissions.some((entry) => entry.reason === 'POSITION_INVALID' && entry.markerId === 'passenger-marker:BROKEN:ride:r1'), true);
  assert.equal(layer.omissions.some((entry) => entry.reason === 'ANCHOR_MISSING' && entry.markerId === 'passenger-marker:OMITTED:ride:r1'), true);
  const vehicleMarkers = layer.markers.filter((marker) => marker.kind === 'VEHICLE');
  assert.equal(vehicleMarkers.every((marker) => marker.markerId === `fleet-marker:${marker.vehicleId}`), true);
  assert.equal(vehicleMarkers.length, 9);
  const ids = vehicleMarkers.map((marker) => marker.vehicleId);
  assert.deepEqual(ids, [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  const taxi1 = vehicleMarkers.find((marker) => marker.vehicleId === TAXI_1);
  assert.equal(taxi1.role, 'T');
  assert.equal(taxi1.x, 10);
  assert.equal(taxi1.z, -12);
  assert.equal(taxi1.selected, true);
  assert.equal(taxi1.activeRideTaxi, true);
  const civ = vehicleMarkers.find((marker) => marker.vehicleId === CIV_1);
  assert.equal(civ.role, 'C');
  const passengerMarker = layer.markers.find((marker) => marker.kind === 'PASSENGER');
  assert.equal(passengerMarker.x, 120);
  assert.equal(passengerMarker.z, -240);
  assert.equal(passengerMarker.shortLabel, 'P');
  assert.equal(passengerMarker.taxiId, TAXI_1);
  assert.equal(passengerMarker.rideId, 'ride:r1');

  const many = [];
  for (let index = 0; index < 120; index += 1) {
    many.push(makeActor(`vehicle:cap:TAXI:${String(index + 1).padStart(4, '0')}`, 'TAXI', { x: index, z: index }));
  }
  const capped = projectFleetMarkerLayer({ fleetVehicles: many, passengerFrame: { taxiId: null, markers: [{ markerId: 'p', shortLabel: 'P', position: { x: 1, y: 0, z: 2 } }], omissions: [] } });
  assert.equal(capped.markerCount, 110);
  assert.equal(capped.vehicleMarkerCount, 110);
  assert.equal(capped.passengerMarkerCount, 0);
  assert.equal(capped.truncated, 11);
  assert.equal(capped.omissions.some((entry) => entry.reason === 'MARKER_CAPACITY'), true);

  const empty = projectFleetMarkerLayer({});
  assert.equal(empty.markerCount, 0);
  assert.deepEqual(empty.markers, []);
});

/* -------------------------------------------------------------------------- */
/* Host key collision handling                                                */
/* -------------------------------------------------------------------------- */

test('host key resolution keeps E/U/Z mode actions, K/F2/F4/O/B commands and binds N only when not remapped', async () => {
  assert.equal(FLEET_PANEL_HOTKEY, 'KeyN');
  assert.equal(KPI_PANEL_HOTKEY, 'K');
  assert.equal(MISSIONS_PANEL_HOTKEY, 'F4');
  assert.equal(FLEET_HOST_KEY_POLICY.FLEET_PANEL_KEY, 'KeyN');
  assert.equal(FLEET_HOST_KEY_POLICY.KPI_KEY, 'KeyK');
  assert.deepEqual(FLEET_HOST_KEY_POLICY.KEPT_COMMAND_KEYS, ['KeyK', 'F2', 'F4', 'KeyO', 'KeyB']);
  assert.equal(FLEET_HOST_KEY_POLICY.N_PRECEDENCE, 'mode-action-when-bound-else-fleet-panel');
  assert.equal(BASE_RESERVED_KEYS.includes('KeyN'), false);
  for (const reserved of ['KeyK', 'F2', 'F4', 'KeyO', 'KeyB']) {
    assert.equal(BASE_RESERVED_KEYS.includes(reserved), true, `${reserved} must stay reserved`);
  }

  const commands = { ...BASE_COMMAND_BINDINGS, KeyO: 'settings', KeyB: 'reset' };
  assert.equal(commands.KeyK, 'kpi');
  assert.equal(commands.F2, 'learning');
  assert.equal(commands.F4, 'missions');
  assert.equal(commands.KeyO, 'settings');
  assert.equal(commands.KeyB, 'reset');
  assert.equal(Object.prototype.hasOwnProperty.call(commands, 'KeyN'), false);

  const settings = createSettings();
  assert.equal(settings.bindings.TAKE_MANUAL, 'KeyE');
  assert.equal(settings.bindings.REQUEST_LEARNING, 'KeyU');
  assert.equal(settings.bindings.RETURN_TO_AUTO, 'KeyZ');
  const resolveMode = (code) => settings.resolveAction(code);

  for (const [code, expected] of [['KeyE', 'TAKE_MANUAL'], ['KeyU', 'REQUEST_LEARNING'], ['KeyZ', 'RETURN_TO_AUTO']]) {
    const route = resolveFleetHostKey(code, { resolveModeAction: resolveMode, commands });
    assert.equal(route.owner, 'mode', `${code} must remain a mode action`);
    assert.equal(route.action, expected);
    assert.equal(route.modeAction, expected);
  }
  for (const [code, expected] of [['KeyK', 'kpi'], ['F2', 'learning'], ['F4', 'missions'], ['KeyO', 'settings'], ['KeyB', 'reset']]) {
    const route = resolveFleetHostKey(code, { resolveModeAction: resolveMode, commands });
    assert.equal(route.owner, 'command', `${code} must remain a host command`);
    assert.equal(route.action, expected);
    assert.equal(route.action === 'fleet', false);
  }
  const fleetRoute = resolveFleetHostKey('KeyN', { resolveModeAction: resolveMode, commands });
  assert.equal(fleetRoute.owner, 'fleet');
  assert.equal(fleetRoute.action, 'fleet');
  assert.equal(fleetRoute.modeAction, null);

  // Existing remap behavior stays valid: TAKE_MANUAL->F6 and REQUEST_LEARNING->N.
  const remapF6 = settings.remap('TAKE_MANUAL', 'F6');
  assert.equal(remapF6.ok, true);
  assert.equal(settings.resolveAction('F6'), 'TAKE_MANUAL');
  assert.equal(settings.resolveAction('KeyE'), null);
  const remapN = settings.remap('REQUEST_LEARNING', 'KeyN');
  assert.equal(remapN.ok, true);
  assert.equal(remapN.changed, true);
  const nRoute = resolveFleetHostKey('KeyN', { resolveModeAction: resolveMode, commands });
  assert.equal(nRoute.owner, 'mode');
  assert.equal(nRoute.action, 'REQUEST_LEARNING');
  assert.equal(nRoute.modeAction, 'REQUEST_LEARNING');

  // Reserved command keys remain refused for remapping; fleet panel never claims K.
  assert.equal(settings.remap('TAKE_MANUAL', 'KeyK').reason, SETTINGS_REASONS.RESERVED_KEY_COLLISION);
  assert.equal(settings.remap('TAKE_MANUAL', 'F2').reason, SETTINGS_REASONS.RESERVED_KEY_COLLISION);
  assert.equal(settings.remap('TAKE_MANUAL', 'F4').reason, SETTINGS_REASONS.RESERVED_KEY_COLLISION);
  assert.equal(settings.remap('TAKE_MANUAL', 'KeyO').reason, SETTINGS_REASONS.RESERVED_KEY_COLLISION);

  // Host source keeps the documented commands map layered above mode actions,
  // handles the fleet key via the constant, and never adds another listener.
  const mainSource = await readFile(join(ROOT, 'src', 'main.js'), 'utf8');
  const commandMatch = mainSource.match(/const commands = \{([^}]+)\};/);
  assert.ok(commandMatch);
  assert.equal(/KeyN\s*:/.test(commandMatch[1]), false);
  assert.equal(/KeyK\s*:\s*'kpi'/.test(commandMatch[1]), true);
  assert.equal(/F2\s*:\s*'learning'/.test(commandMatch[1]), true);
  assert.equal(/F4\s*:\s*'missions'/.test(commandMatch[1]), true);
  assert.equal(mainSource.includes('FLEET_PANEL_HOTKEY'), true);
  assert.equal((mainSource.match(/addEventListener\('keydown'/g) || []).length, 1);
});
