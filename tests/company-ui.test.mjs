/**
 * Deterministic tests for PBI 349: company finance/evolution projections and
 * the accessible Company panel on the PBI 336 host. Uses a fake DOM, explicit
 * 120 Hz ticks and real in-memory company finance/evolution/registry instances;
 * no browser, wall clock, timers or unseeded randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPANY_COST_CATEGORY_LIST,
  createCompanyFinanceLedger,
} from '../src/sim/company-finance.js';
import {
  DEFAULT_COST_UPGRADE_CATALOG,
  DEFAULT_VEHICLE_OFFER_CATALOG,
  createCompanyEvolution,
  createFleetRegistryEvolutionPort,
} from '../src/sim/company-evolution.js';
import { createFleetRegistry } from '../src/sim/fleet-registry.js';
import { PANEL_CLOSE_REASONS, PANEL_REFRESH_CODES, createPanelHost } from '../src/ui/panels.js';
import {
  COMPANY_PANEL_DEFAULT_MONTH_WINDOW,
  COMPANY_PANEL_LABELS,
  COMPANY_PANEL_MAX_MONTH_WINDOW,
  COMPANY_UI_CODES,
  COMPANY_UI_REFRESH_TICKS,
  buildCompanyProjection,
  createCompanyPanel,
  createCompanyUiService,
  formatMinorUnitsSda,
  normalizeCompanyMonthWindow,
} from '../src/ui/company-panel.js';
import { assertCanonicalEqual, canonicalJSON } from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const SMALL_CLOCK = Object.freeze({ daySeconds: 1, daysPerMonth: 2 });
const SMALL_MONTH = 240; // 2 simulated days at 120 Hz

function rideInput(rideId, tick, overrides = {}) {
  return {
    rideId,
    tick,
    terminalState: 'COMPLETED',
    terminalReason: null,
    passengerAboard: true,
    revenueMinorUnits: 500_000,
    plannedDistanceM: 4000,
    incidentCount: 1,
    settlementId: `ride-settlement:${rideId}`,
    pricingVersion: 'tariffs-sda-v1',
    ...overrides,
  };
}

function fleetConfig(overrides = {}) {
  return {
    schemaVersion: 1,
    units: 'SI',
    sessionId: 'session-company-ui',
    worldEpoch: 0,
    scenarioId: 'company-ui-fixture',
    seed: 20261217,
    namespace: 'city:company-ui:349',
    taxiCount: 20,
    civilianCount: 20,
    profile: { profileId: 'city-profile', versionId: 'profile-v1' },
    ...overrides,
  };
}

function createFakeActorPort() {
  const calls = [];
  const actors = new Map();
  return {
    calls,
    actors,
    spawnActorForVehicle({ vehicle, tick, offerId }) {
      calls.push({ type: 'spawn', vehicleId: vehicle.vehicleId, slot: vehicle.slot, classId: vehicle.classId, tick, offerId });
      const laneId = `lane:test:${vehicle.slot}`;
      const actor = {
        vehicleId: vehicle.vehicleId,
        laneId,
        route: {
          path: [laneId, `lane:test:${vehicle.slot + 1}`],
          access: 'TAXI',
          destinationId: `lane:test:${vehicle.slot + 1}`,
        },
        incarnation: 1,
      };
      actors.set(vehicle.vehicleId, actor);
      return { ok: true, actor };
    },
    removeActorForVehicle(vehicleId, removeOptions = {}) {
      calls.push({ type: 'remove', vehicleId, tick: removeOptions.tick ?? null });
      actors.delete(vehicleId);
      return { ok: true };
    },
    getActor(vehicleId) {
      return actors.get(vehicleId) ?? null;
    },
  };
}

function createCompanyFixture(options = {}) {
  const finance = createCompanyFinanceLedger({
    clockConfig: SMALL_CLOCK,
    initialCashMinorUnits: options.initialCashMinorUnits ?? 20_000_000,
    tick: 0,
  });
  const registry = createFleetRegistry(fleetConfig(options.fleetOverrides));
  const actorPort = options.actorPort ?? createFakeActorPort();
  const fleet = createFleetRegistryEvolutionPort({ registry, actorPort });
  const evolution = createCompanyEvolution({
    finance,
    fleet,
    clockConfig: SMALL_CLOCK,
    tick: 0,
  });
  return { finance, registry, actorPort, fleet, evolution };
}

function businessFingerprint(finance, evolution, registry) {
  return canonicalJSON({
    totals: finance.totals(),
    investments: finance.investments(),
    entries: finance.entries(),
    purchases: evolution.purchases(),
    upgrades: evolution.upgrades(),
    journal: evolution.investmentJournal(),
    fleetCounts: registry.counts(),
  });
}

/** Ledger with three AVAILABLE simulated months (negative, positive, zero revenue) and a NO_DATA month. */
function createMonthsFixture() {
  const fixture = createCompanyFixture({ initialCashMinorUnits: 1_000_000 });
  assert.equal(fixture.evolution.applyFixedCosts({ tick: 0 }).status, 'APPLIED');
  const m1 = fixture.evolution.recordRideCost(rideInput('ride-m1', 300, {
    revenueMinorUnits: 500_000,
    plannedDistanceM: 4000,
    incidentCount: 1,
  }));
  assert.equal(m1.status, 'RECORDED');
  const m2 = fixture.evolution.recordRideCost(rideInput('ride-m2-zero', 500, {
    revenueMinorUnits: 0,
    plannedDistanceM: 1000,
    incidentCount: 0,
  }));
  assert.equal(m2.status, 'RECORDED');
  fixture.finance.setTick(750);
  fixture.evolution.advanceTo(750);
  return { ...fixture, tick: 750 };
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

function createUiRig(options = {}) {
  const clock = { tick: options.tick ?? 0 };
  const fixture = options.fixture ?? createCompanyFixture({
    initialCashMinorUnits: options.initialCashMinorUnits ?? 20_000_000,
    fleetOverrides: options.fleetOverrides,
  });
  const { doc, host, port } = makeUiHost();
  const service = createCompanyUiService({
    finance: fixture.finance,
    evolution: fixture.evolution,
    getTick: () => clock.tick,
  });
  const wrapper = createCompanyPanel({ host, service, triggerParent: doc.body });
  return { ...fixture, clock, doc, host, port, service, wrapper, panel: wrapper.panel };
}

/* -------------------------------------------------------------------------- */
/* Indicators and structural separation                                       */
/* -------------------------------------------------------------------------- */

test('company-ui indicators copy real finance/evolution read models, mark negative profit explicitly and keep open fleet basis UNAVAILABLE', () => {
  assert.equal(formatMinorUnitsSda(0), '0 SDA');
  assert.equal(formatMinorUnitsSda(-14500), '-145 SDA');
  assert.equal(formatMinorUnitsSda(null), 'no data');

  const fixture = createMonthsFixture();
  const service = createCompanyUiService({
    finance: fixture.finance,
    evolution: fixture.evolution,
    getTick: () => fixture.tick,
  });
  const financeBefore = canonicalJSON(fixture.finance.snapshot());
  const evolutionBefore = canonicalJSON(fixture.evolution.snapshot());
  const projection = service.read({ tick: fixture.tick, months: 12 });
  assert.equal(projection.ok, true);
  assert.equal(projection.version, '349-company-panel-v1');
  assert.equal(projection.tick, 750);

  const totals = fixture.finance.totals();
  assert.equal(totals.revenueMinorUnits, 500_000);
  assert.equal(totals.netCostMinorUnits, 710_500);
  assert.equal(totals.profitMinorUnits, -210_500);
  assert.equal(totals.profitIsNegative, true);
  assert.equal(totals.cashMinorUnits, 789_500);
  assert.equal(fixture.evolution.companyLevel(), 1);

  const indicators = projection.indicators;
  assert.equal(indicators.revenue.minorUnits, totals.revenueMinorUnits);
  assert.equal(indicators.revenue.display, '5000 SDA');
  assert.equal(indicators.netOperatingCosts.minorUnits, totals.netCostMinorUnits);
  assert.equal(indicators.netOperatingCosts.display, '7105 SDA');
  assert.equal(indicators.profit.minorUnits, totals.profitMinorUnits);
  assert.equal(indicators.profit.isNegative, true);
  assert.equal(indicators.profit.sign, 'NEGATIVE');
  assert.equal(indicators.profit.display, '-2105 SDA');
  assert.match(indicators.profit.label, /-2105 SDA \(NEGATIVE\)/);
  assert.equal(indicators.cash.minorUnits, totals.cashMinorUnits);
  assert.equal(indicators.cash.display, '7895 SDA');
  assert.equal(indicators.companyLevel.level, 1);
  assert.equal(indicators.companyLevel.levelTableVersion, 'company-levels-v1');
  assert.equal(indicators.fleetValue.state, 'UNAVAILABLE');
  assert.equal(indicators.fleetValue.reason, 'INITIAL_FLEET_ACQUISITION_BASIS_OPEN');
  assert.equal(indicators.fleetValue.valueMinorUnits, null);
  assert.match(indicators.fleetValue.display, /UNAVAILABLE \[INITIAL_FLEET_ACQUISITION_BASIS_OPEN\]/);
  assert.equal(indicators.fleetValue.ownedAcquisitionValueMinorUnits, 0);
  assert.match(indicators.fleetValue.note, /no initial fleet basis is invented/);

  // Structural zero side effects and no mutation from read.
  assert.equal(projection.historyScans, 0);
  assert.equal(projection.xpWrites, 0);
  assert.equal(projection.economyWrites, 0);
  assert.equal(projection.profileWrites, 0);
  assert.equal(projection.tariffWrites, 0);
  assert.equal(projection.styleWrites, 0);
  assert.equal(projection.ledgerWrites, 0);
  assert.equal(service.stats().reads, 1);
  assert.equal(service.stats().historyScans, 0);
  assert.equal(service.stats().xpWrites, 0);
  assert.equal(service.stats().economyWrites, 0);
  assert.equal(service.stats().profileWrites, 0);
  assert.equal(service.stats().tariffWrites, 0);
  assert.equal(service.stats().styleWrites, 0);
  assert.equal(service.stats().globalListeners, 0);
  assert.equal(canonicalJSON(fixture.finance.snapshot()), financeBefore, 'read must not mutate the finance ledger');
  assert.equal(canonicalJSON(fixture.evolution.snapshot()), evolutionBefore, 'read must not mutate company evolution');

  // Fresh ledger: real zeros in totals, one elapsed NO_DATA month, no invented values.
  const fresh = createCompanyFixture({ initialCashMinorUnits: 5_000_000 });
  const freshService = createCompanyUiService({
    finance: fresh.finance,
    evolution: fresh.evolution,
    getTick: () => 0,
  });
  const freshProjection = freshService.read({ tick: 0, months: 12 });
  assert.equal(freshProjection.indicators.revenue.minorUnits, 0);
  assert.equal(freshProjection.indicators.revenue.display, '0 SDA');
  assert.equal(freshProjection.indicators.profit.isNegative, false);
  assert.equal(freshProjection.indicators.profit.sign, 'ZERO');
  assert.equal(freshProjection.indicators.profit.display, '0 SDA');
  assert.equal(freshProjection.indicators.cash.display, '50000 SDA');
  assert.equal(freshProjection.months.length, 1);
  assert.equal(freshProjection.months[0].state, 'NO_DATA');
  assert.equal(freshProjection.lastCostedRide.state, 'NO_DATA');

  // Invalid projection input reports unavailable instead of inventing data.
  const invalid = buildCompanyProjection({});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, COMPANY_UI_CODES.READ_MODEL_UNAVAILABLE);
  assert.equal(invalid.historyScans, 0);
  assert.equal(invalid.xpWrites, 0);
});

/* -------------------------------------------------------------------------- */
/* Months, chart/table ordering and exact window sums                         */
/* -------------------------------------------------------------------------- */

test('company-ui months are chronological finance months with NO_DATA vs real zero vs negative profit, shared by chart/table and exact sums', () => {
  assert.equal(COMPANY_PANEL_DEFAULT_MONTH_WINDOW, 12);
  assert.equal(COMPANY_PANEL_MAX_MONTH_WINDOW, 24);
  assert.equal(normalizeCompanyMonthWindow(undefined), 12);
  assert.equal(normalizeCompanyMonthWindow(0), 1);
  assert.equal(normalizeCompanyMonthWindow(99), 24);

  const fixture = createMonthsFixture();
  const service = createCompanyUiService({
    finance: fixture.finance,
    evolution: fixture.evolution,
    getTick: () => fixture.tick,
  });
  const projection = service.read({ tick: fixture.tick, months: 12 });
  assert.equal(projection.windowMonths, 12);
  assert.equal(projection.monthWindow.window, 12);
  assert.equal(projection.monthWindow.maxWindow, 24);
  assert.equal(projection.monthWindow.presentCount, 3);
  assert.equal(projection.monthWindow.noDataCount, 1);
  assert.equal(projection.months.length, 4, 'only elapsed simulated months are listed, never 12 invented slots');
  assert.deepEqual(projection.months.map((month) => month.monthNumber), [1, 2, 3, 4]);
  assert.deepEqual(projection.months.map((month) => month.state), [
    'AVAILABLE', 'AVAILABLE', 'AVAILABLE', 'NO_DATA',
  ]);

  const [m0, m1, m2, m3] = projection.months;
  // Month 0: fixed costs only, real negative profit and zero revenue.
  assert.equal(m0.revenueMinorUnits, 0);
  assert.equal(m0.display.revenue, '0 SDA');
  assert.equal(m0.profitMinorUnits, -400_000);
  assert.equal(m0.profitIsNegative, true);
  assert.equal(m0.profitMarker, 'NEGATIVE');
  assert.equal(m0.profitLabel, '-4000 SDA (NEGATIVE)');
  assert.equal(m0.categories.INSURANCE, 120_000);
  assert.equal(m0.categories.SALARIES, 240_000);
  assert.equal(m0.categories.LICENSES, 40_000);
  // Month 1: positive profit.
  assert.equal(m1.revenueMinorUnits, 500_000);
  assert.equal(m1.profitMinorUnits, 204_000);
  assert.equal(m1.profitIsNegative, false);
  assert.equal(m1.profitMarker, 'POSITIVE');
  assert.equal(m1.display.profit, '2040 SDA');
  // Month 2: real zero revenue, negative profit preserved.
  assert.equal(m2.revenueMinorUnits, 0);
  assert.equal(m2.display.revenue, '0 SDA');
  assert.equal(m2.profitMinorUnits, -14_500);
  assert.equal(m2.profitIsNegative, true);
  assert.equal(m2.profitLabel, '-145 SDA (NEGATIVE)');
  // Month 3: absent bucket -> NO_DATA/null/"no data".
  assert.equal(m3.state, 'NO_DATA');
  assert.equal(m3.revenueMinorUnits, null);
  assert.equal(m3.profitMinorUnits, null);
  assert.equal(m3.netCostMinorUnits, null);
  assert.equal(m3.display.revenue, 'no data');
  assert.equal(m3.display.profit, 'no data');
  assert.equal(m3.profitLabel, 'no data');
  for (const category of COMPANY_COST_CATEGORY_LIST) {
    assert.equal(m3.categories[category], null);
  }

  // Chart and table iterate the same ordered month list.
  assert.equal(projection.chart.observationCount, projection.months.length);
  assert.deepEqual(
    projection.chart.points.map((point) => point.rowKey),
    projection.months.map((month) => month.rowKey),
  );
  assert.deepEqual(
    projection.tables.months.rows.map((row) => row.rowKey),
    projection.months.map((month) => month.rowKey),
  );
  for (let index = 0; index < projection.months.length; index += 1) {
    const month = projection.months[index];
    const point = projection.chart.points[index];
    const row = projection.tables.months.rows[index];
    assert.equal(point.value, month.profitMinorUnits);
    assert.equal(point.state, month.state);
    assert.equal(point.display, month.profitIsNegative ? month.profitLabel : month.display.profit);
    assert.equal(row.state, month.state);
    assert.equal(row.revenue, month.display.revenue);
    assert.equal(row.netCost, month.display.netCost);
    assert.equal(row.profit, month.profitLabel);
  }

  // Exact sums over AVAILABLE months; average is exact sum / available months.
  const summary = projection.windowSummary;
  assert.equal(summary.availableMonthCount, 3);
  assert.equal(summary.noDataMonthCount, 1);
  assert.equal(summary.revenueMinorUnits, 500_000);
  assert.equal(summary.netCostMinorUnits, 710_500);
  assert.equal(summary.profitMinorUnits, -210_500);
  assert.equal(summary.profitLabel, '-2105 SDA (NEGATIVE)');
  assert.equal(summary.averageExactFromSums, true);
  assert.equal(summary.averageMonthlyProfitMinorUnits, -210_500 / 3);
  assert.notEqual(summary.averageMonthlyProfitMinorUnits, Math.round(-210_500 / 3));
  assert.match(summary.averageMonthlyProfitDisplay, /exact sum -210500 \/ 3 months/);
  assert.equal(summary.categories.ENERGY, 30_000);
  assert.equal(summary.categories.MAINTENANCE, 22_500);
  assert.equal(summary.categories.INCIDENT, 250_000);
  assert.equal(summary.categories.SERVICE, 8_000);
  assert.equal(summary.categories.INSURANCE, 120_000);
  assert.equal(summary.categories.SALARIES, 240_000);
  assert.equal(summary.categories.LICENSES, 40_000);
  assert.equal(summary.grossCategoryMinorUnits, 710_500);

  // Max window selector uses the real 24-month max while listing elapsed months only.
  const wider = service.read({ tick: fixture.tick, months: 99 });
  assert.equal(wider.windowMonths, 24);
  assert.equal(wider.monthWindow.window, 24);
  assert.equal(wider.months.length, 4);

  // Fresh ledger with only NO_DATA has null window totals/averages, not zeros.
  const fresh = createCompanyFixture({ initialCashMinorUnits: 5_000_000 });
  const freshService = createCompanyUiService({
    finance: fresh.finance,
    evolution: fresh.evolution,
    getTick: () => 0,
  });
  const freshProjection = freshService.read({ tick: 0, months: 12 });
  assert.equal(freshProjection.months.length, 1);
  assert.equal(freshProjection.windowSummary.availableMonthCount, 0);
  assert.equal(freshProjection.windowSummary.revenueMinorUnits, null);
  assert.equal(freshProjection.windowSummary.profitMinorUnits, null);
  assert.equal(freshProjection.windowSummary.averageMonthlyProfitMinorUnits, null);
  assert.equal(freshProjection.windowSummary.averageMonthlyProfitDisplay, 'no data');
  assert.equal(freshProjection.windowSummary.profitLabel, 'no data');
});

/* -------------------------------------------------------------------------- */
/* Costs and last costed ride                                                 */
/* -------------------------------------------------------------------------- */

test('company-ui costs list all seven categories with exact last-month/window totals/share and last costed ride category quantities', () => {
  const fixture = createMonthsFixture();
  const service = createCompanyUiService({
    finance: fixture.finance,
    evolution: fixture.evolution,
    getTick: () => 500,
  });
  const projection = service.read({ tick: 500, months: 12 });
  assert.equal(projection.costs.categories.length, 7);
  assert.deepEqual(
    projection.costs.categories.map((row) => row.category),
    ['ENERGY', 'MAINTENANCE', 'INCIDENT', 'SERVICE', 'INSURANCE', 'SALARIES', 'LICENSES'],
  );
  const byCategory = Object.fromEntries(projection.costs.categories.map((row) => [row.category, row]));
  assert.equal(byCategory.ENERGY.lastMonthMinorUnits, 6_000);
  assert.equal(byCategory.ENERGY.lastMonthDisplay, '60 SDA');
  assert.equal(byCategory.MAINTENANCE.lastMonthMinorUnits, 4_500);
  assert.equal(byCategory.MAINTENANCE.lastMonthDisplay, '45 SDA');
  assert.equal(byCategory.INCIDENT.lastMonthMinorUnits, 0);
  assert.equal(byCategory.INCIDENT.lastMonthDisplay, '0 SDA');
  assert.equal(byCategory.SERVICE.lastMonthMinorUnits, 4_000);
  assert.equal(byCategory.SERVICE.lastMonthDisplay, '40 SDA');
  assert.equal(byCategory.INSURANCE.lastMonthMinorUnits, 0);
  assert.equal(byCategory.INSURANCE.lastMonthDisplay, '0 SDA');
  assert.equal(byCategory.SALARIES.lastMonthMinorUnits, 0);
  assert.equal(byCategory.SALARIES.lastMonthDisplay, '0 SDA');
  assert.equal(byCategory.LICENSES.lastMonthMinorUnits, 0);
  assert.equal(byCategory.LICENSES.lastMonthDisplay, '0 SDA');

  assert.equal(byCategory.ENERGY.windowTotalMinorUnits, 30_000);
  assert.equal(byCategory.ENERGY.windowTotalDisplay, '300 SDA');
  assert.equal(byCategory.MAINTENANCE.windowTotalMinorUnits, 22_500);
  assert.equal(byCategory.INCIDENT.windowTotalMinorUnits, 250_000);
  assert.equal(byCategory.SERVICE.windowTotalMinorUnits, 8_000);
  assert.equal(byCategory.INSURANCE.windowTotalMinorUnits, 120_000);
  assert.equal(byCategory.SALARIES.windowTotalMinorUnits, 240_000);
  assert.equal(byCategory.LICENSES.windowTotalMinorUnits, 40_000);
  let shareDenominator = 0;
  for (const row of projection.costs.categories) {
    assert.ok(row.share, `${row.category} needs a share`);
    assert.equal(row.share.numeratorMinorUnits, row.windowTotalMinorUnits);
    assert.equal(row.share.denominatorMinorUnits, 710_500);
    assert.equal(row.share.ratio, row.windowTotalMinorUnits / 710_500);
    assert.equal(row.share.percentText, `${((row.windowTotalMinorUnits / 710_500) * 100).toFixed(2)}%`);
    assert.equal(row.shareDisplay, row.share.percentText);
    shareDenominator += row.share.denominatorMinorUnits;
  }
  assert.equal(shareDenominator, 7 * 710_500);
  assert.equal(byCategory.INCIDENT.share.numeratorMinorUnits, 250_000);
  assert.equal(byCategory.INCIDENT.share.denominatorMinorUnits, 710_500);
  assert.equal(byCategory.INCIDENT.share.basisPoints, Math.round((250_000 * 10_000) / 710_500));
  assert.equal(projection.costs.windowGrossCategoryMinorUnits, 710_500);
  assert.equal(projection.costs.windowNetCostMinorUnits, 710_500);
  assert.equal(projection.costs.windowAdjustmentMinorUnits, 0);
  assert.equal(projection.costs.lastMonthState, 'AVAILABLE');
  assert.equal(projection.costs.lastMonthPeriodId, 'month:economy-clock-v1:120hz:1s:2d:e0:m2');
  assert.equal(projection.indicators.fleetValue.ownedAcquisitionValueMinorUnits, 0);

  // Last costed ride = most recently recorded entry with all seven categories explicit.
  const ride = projection.lastCostedRide;
  assert.equal(ride.state, 'AVAILABLE');
  assert.equal(ride.rideId, 'ride-m2-zero');
  assert.equal(ride.terminalState, 'COMPLETED');
  assert.equal(ride.revenueMinorUnits, 0);
  assert.equal(ride.revenueDisplay, '0 SDA');
  assert.equal(ride.grossCostMinorUnits, 14_500);
  assert.equal(ride.netCostMinorUnits, 14_500);
  assert.equal(ride.profitMinorUnits, -14_500);
  assert.equal(ride.profitIsNegative, true);
  assert.equal(ride.profitLabel, '-145 SDA (NEGATIVE)');
  assert.equal(ride.plannedDistanceM, 1000);
  assert.equal(ride.incidentCount, 0);
  assert.equal(Object.keys(ride.categories).length, 7);
  assert.equal(ride.categories.ENERGY.state, 'AVAILABLE');
  assert.equal(ride.categories.ENERGY.present, true);
  assert.equal(ride.categories.ENERGY.quantity, 1);
  assert.equal(ride.categories.ENERGY.unit, 'km');
  assert.equal(ride.categories.ENERGY.rateMinorUnits, 6_000);
  assert.equal(ride.categories.ENERGY.amountMinorUnits, 6_000);
  assert.match(ride.categories.ENERGY.display, /^1 km .* 60 SDA\/km = 60 SDA$/);
  assert.equal(ride.categories.MAINTENANCE.quantity, 1);
  assert.equal(ride.categories.MAINTENANCE.unit, 'km');
  assert.equal(ride.categories.MAINTENANCE.amountMinorUnits, 4_500);
  assert.equal(ride.categories.INCIDENT.quantity, 0);
  assert.equal(ride.categories.INCIDENT.unit, 'incident');
  assert.equal(ride.categories.INCIDENT.amountMinorUnits, 0);
  assert.equal(ride.categories.SERVICE.quantity, 1);
  assert.equal(ride.categories.SERVICE.unit, 'ride');
  assert.equal(ride.categories.SERVICE.amountMinorUnits, 4_000);
  for (const fixed of ['INSURANCE', 'SALARIES', 'LICENSES']) {
    assert.equal(ride.categories[fixed].present, false);
    assert.equal(ride.categories[fixed].state, 'NOT_ON_RIDE');
    assert.equal(ride.categories[fixed].quantity, null);
    assert.equal(ride.categories[fixed].amountMinorUnits, null);
    assert.match(ride.categories[fixed].display, /monthly fixed category/);
  }
  // Compare directly with the real entry read model.
  const realEntry = fixture.finance.entryReadModel('ride-m2-zero');
  assert.equal(ride.netCostMinorUnits, realEntry.netCostMinorUnits);
  assert.equal(ride.profitMinorUnits, realEntry.profitMinorUnits);
  assert.equal(ride.grossCostMinorUnits, realEntry.grossCostMinorUnits);

  // At tick 750 the latest month is NO_DATA -> explicit missing last-month values.
  const withNoDataMonth = service.read({ tick: 750, months: 12 });
  for (const row of withNoDataMonth.costs.categories) {
    assert.equal(row.lastMonthMinorUnits, null);
    assert.equal(row.lastMonthDisplay, 'no data');
  }
  assert.equal(withNoDataMonth.costs.lastMonthState, 'NO_DATA');

  // Fresh ledger: no costed ride, null category totals/shares, explicit no data.
  const fresh = createCompanyFixture({ initialCashMinorUnits: 5_000_000 });
  const freshService = createCompanyUiService({
    finance: fresh.finance,
    evolution: fresh.evolution,
    getTick: () => 0,
  });
  const freshProjection = freshService.read({ tick: 0, months: 12 });
  assert.equal(freshProjection.lastCostedRide.state, 'NO_DATA');
  assert.equal(freshProjection.lastCostedRide.reason, 'NO_COSTED_RIDES');
  assert.equal(freshProjection.lastCostedRide.rideId, null);
  assert.equal(freshProjection.lastCostedRide.profitMinorUnits, null);
  assert.equal(freshProjection.lastCostedRide.categories.ENERGY.quantity, null);
  assert.equal(freshProjection.lastCostedRide.categories.ENERGY.display, 'no data');
  for (const row of freshProjection.costs.categories) {
    assert.equal(row.lastMonthMinorUnits, null);
    assert.equal(row.lastMonthDisplay, 'no data');
    assert.equal(row.windowTotalMinorUnits, null);
    assert.equal(row.windowTotalDisplay, 'no data');
    assert.equal(row.share, null);
    assert.equal(row.shareDisplay, 'n/a');
  }
});

/* -------------------------------------------------------------------------- */
/* Investments: catalogs, states, refunds, pending upgrades and history        */
/* -------------------------------------------------------------------------- */

test('company-ui investments expose every versioned offer/upgrade with cost, effect/cap, states and disabled reasons without inventing entries', () => {
  const catalogFixture = createCompanyFixture({ initialCashMinorUnits: 20_000_000 });
  const catalogService = createCompanyUiService({
    finance: catalogFixture.finance,
    evolution: catalogFixture.evolution,
    getTick: () => 0,
  });
  const projection = catalogService.read({ tick: 0, months: 12 });
  const investments = projection.investments;
  assert.equal(investments.offerCatalogVersion, 'company-vehicle-offers-v1');
  assert.equal(investments.upgradeCatalogVersion, 'company-cost-upgrades-v1');
  assert.equal(investments.offers.length, 6);
  assert.equal(investments.upgrades.length, 5);
  assert.deepEqual(
    investments.offers.map((offer) => offer.offerId),
    DEFAULT_VEHICLE_OFFER_CATALOG.offers.map((offer) => offer.offerId),
  );
  assert.deepEqual(
    investments.upgrades.map((upgrade) => upgrade.upgradeId),
    DEFAULT_COST_UPGRADE_CATALOG.upgrades.map((upgrade) => upgrade.upgradeId),
  );
  for (const offer of investments.offers) {
    const source = DEFAULT_VEHICLE_OFFER_CATALOG.offers.find((entry) => entry.offerId === offer.offerId);
    assert.equal(offer.kind, 'offer');
    assert.equal(offer.classId, source.classId);
    assert.equal(offer.costMinorUnits, source.costMinorUnits);
    assert.equal(offer.costDisplay, formatMinorUnitsSda(source.costMinorUnits));
    assert.equal(offer.requiredLevel, source.requiredLevel);
    assert.match(offer.effect.display, new RegExp(source.classId));
    assert.equal(typeof offer.actionEnabled, 'boolean');
    assert.equal(offer.disabled, !offer.actionEnabled);
    if (offer.disabled) {
      assert.equal(typeof offer.disabledReason, 'string');
      assert.equal(typeof offer.disabledDetail, 'string');
      assert.ok(offer.disabledDetail.length > 0);
    } else {
      assert.equal(offer.state, 'AVAILABLE');
      assert.equal(offer.disabledReason, null);
      assert.equal(offer.disabledDetail, null);
    }
  }
  for (const upgrade of investments.upgrades) {
    const source = DEFAULT_COST_UPGRADE_CATALOG.upgrades.find((entry) => entry.upgradeId === upgrade.upgradeId);
    assert.equal(upgrade.kind, 'upgrade');
    assert.equal(upgrade.category, source.category);
    assert.equal(upgrade.costMinorUnits, source.costMinorUnits);
    assert.equal(upgrade.costDisplay, formatMinorUnitsSda(source.costMinorUnits));
    assert.equal(upgrade.requiredLevel, source.requiredLevel);
    assert.equal(upgrade.declaredEffectBasisPoints, source.declaredEffectBasisPoints);
    assert.equal(upgrade.effectiveBasisPoints, Math.min(source.declaredEffectBasisPoints, 5_000));
    assert.equal(upgrade.effectCapBasisPoints, 5_000);
    assert.match(upgrade.effectDisplay, new RegExp(`declared ${source.declaredEffectBasisPoints} bp`));
    assert.match(upgrade.effectDisplay, /actual effective 5000 bp \(cap 5000 bp\)/);
    if (upgrade.disabled) {
      assert.equal(typeof upgrade.disabledReason, 'string');
      assert.ok(upgrade.disabledDetail.length > 0);
    } else {
      assert.equal(upgrade.state, 'AVAILABLE');
    }
  }
  const offersById = Object.fromEntries(investments.offers.map((offer) => [offer.offerId, offer]));
  const upgradesById = Object.fromEntries(investments.upgrades.map((upgrade) => [upgrade.upgradeId, upgrade]));
  assert.equal(offersById['offer-compact-city'].state, 'AVAILABLE');
  assert.equal(offersById['offer-sedan-city'].state, 'AVAILABLE');
  assert.equal(offersById['offer-compact-club'].state, 'LEVEL_REQUIRED');
  assert.equal(offersById['offer-compact-club'].disabledReason, 'LEVEL_REQUIRED');
  assert.match(offersById['offer-compact-club'].disabledDetail, /requires company level 2, current level 1/);
  assert.equal(upgradesById['upgrade-energy-efficiency'].state, 'AVAILABLE');
  assert.equal(upgradesById['upgrade-maintenance-plan'].state, 'AVAILABLE');
  assert.equal(upgradesById['upgrade-incident-prevention'].state, 'LEVEL_REQUIRED');
  assert.equal(upgradesById['upgrade-insurance-package'].state, 'LEVEL_REQUIRED');

  // Insufficient cash state explanation.
  const poor = createCompanyFixture({ initialCashMinorUnits: 100_000 });
  const poorService = createCompanyUiService({
    finance: poor.finance,
    evolution: poor.evolution,
    getTick: () => 0,
  });
  const poorProjection = poorService.read({ tick: 0, months: 12 });
  const poorById = Object.fromEntries(poorProjection.investments.offers.map((offer) => [offer.offerId, offer]));
  assert.equal(poorById['offer-compact-city'].state, 'INSUFFICIENT_CASH');
  assert.equal(poorById['offer-compact-city'].disabledReason, 'INSUFFICIENT_CASH');
  assert.equal(poorById['offer-compact-city'].disabledDetail, 'cost 5000 SDA exceeds available cash 1000 SDA');
  assert.equal(poorById['offer-compact-club'].state, 'LEVEL_REQUIRED', 'level gate is checked before cash like the domain');
  const poorUpgrade = poorProjection.investments.upgrades.find((upgrade) => upgrade.upgradeId === 'upgrade-energy-efficiency');
  assert.equal(poorUpgrade.state, 'INSUFFICIENT_CASH');
  assert.match(poorUpgrade.disabledDetail, /cost 8000 SDA exceeds available cash 1000 SDA/);
});

test('company-ui company level rises only through real reinvestment and unlocks gated catalog rows', () => {
  const fixture = createCompanyFixture({ initialCashMinorUnits: 20_000_000 });
  const service = createCompanyUiService({
    finance: fixture.finance,
    evolution: fixture.evolution,
    getTick: () => 30,
  });
  // Profit alone (with zero investments) never raises the company level.
  assert.equal(fixture.evolution.recordRideCost(rideInput('ride-profit', 20, {
    revenueMinorUnits: 1_000_000,
    plannedDistanceM: 1000,
    incidentCount: 0,
  })).status, 'RECORDED');
  fixture.evolution.advanceTo(30);
  const beforePurchase = service.read({ tick: 30, months: 12 });
  assert.ok(beforePurchase.indicators.profit.minorUnits > 500_000);
  assert.equal(beforePurchase.indicators.companyLevel.level, 1);
  assert.equal(
    beforePurchase.investments.offers.find((offer) => offer.offerId === 'offer-compact-club').state,
    'LEVEL_REQUIRED',
  );

  const purchase = fixture.evolution.purchaseOffer({ offerId: 'offer-compact-city', tick: 30 });
  assert.equal(purchase.ok, true, JSON.stringify(purchase));
  assert.equal(purchase.companyLevelBefore, 1);
  assert.equal(purchase.companyLevelAfter, 2);
  const afterPurchase = service.read({ tick: 30, months: 12 });
  assert.equal(afterPurchase.indicators.companyLevel.level, 2);
  const clubOffer = afterPurchase.investments.offers.find((offer) => offer.offerId === 'offer-compact-club');
  assert.equal(clubOffer.owned, false);
  assert.equal(clubOffer.levelMet, true);
  assert.equal(clubOffer.affordable, true);
  assert.equal(clubOffer.state, 'AVAILABLE');
  assert.equal(clubOffer.actionEnabled, true);
  assert.equal(
    afterPurchase.investments.offers.find((offer) => offer.offerId === 'offer-sedan-club').state,
    'LEVEL_REQUIRED',
  );
});

test('company-ui pending upgrade stays visible until the next simulated month and applies to new cost lines only', () => {
  const fixture = createCompanyFixture({ initialCashMinorUnits: 20_000_000 });
  const { finance, evolution } = fixture;
  const history = evolution.recordRideCost(rideInput('hist-ride', 10, {
    revenueMinorUnits: 600_000,
    plannedDistanceM: 1000,
    incidentCount: 0,
  }));
  assert.equal(history.status, 'RECORDED');
  const historyEntryBefore = canonicalJSON(finance.getEntry('hist-ride'));
  const historyEntryReadBefore = canonicalJSON(finance.entryReadModel('hist-ride'));
  const readModel = finance.entryReadModel('hist-ride');
  const entryBusiness = (model) => canonicalJSON({
    entry: model.entry,
    revenueMinorUnits: model.revenueMinorUnits,
    grossCostMinorUnits: model.grossCostMinorUnits,
    adjustmentMinorUnits: model.adjustmentMinorUnits,
    netCostMinorUnits: model.netCostMinorUnits,
    profitMinorUnits: model.profitMinorUnits,
    adjustments: model.adjustments,
  });
  const historyEntryBusinessBefore = entryBusiness(readModel);
  const monthBefore = finance.getMonth(10);
  assert.equal(monthBefore.energyCostMinorUnits, 6_000);
  assert.equal(monthBefore.netCostMinorUnits, 14_500);

  const purchase = evolution.purchaseUpgrade({ upgradeId: 'upgrade-energy-efficiency', tick: 110 });
  assert.equal(purchase.ok, true, JSON.stringify(purchase));
  assert.equal(purchase.status, 'UPGRADED');
  assert.equal(purchase.pending, true);
  assert.equal(purchase.effectiveFromTick, SMALL_MONTH);
  assert.equal(purchase.companyLevelBefore, 1);
  assert.equal(purchase.companyLevelAfter, 2);
  assert.equal(finance.activeCostScheduleVersion(), 'costs-sda-v1');

  const service = createCompanyUiService({ finance, evolution, getTick: () => 110 });
  const pendingProjection = service.read({ tick: 110, months: 12 });
  const pendingUpgrade = pendingProjection.investments.upgrades.find((upgrade) => upgrade.upgradeId === 'upgrade-energy-efficiency');
  assert.equal(pendingUpgrade.owned, true);
  assert.equal(pendingUpgrade.state, 'PENDING');
  assert.equal(pendingUpgrade.pending, true);
  assert.equal(pendingUpgrade.disabled, true);
  assert.equal(pendingUpgrade.disabledReason, 'PENDING_NEXT_MONTH');
  assert.equal(pendingUpgrade.modifierStatus, 'PENDING');
  assert.equal(pendingUpgrade.effectiveFromTick, SMALL_MONTH);
  assert.match(pendingUpgrade.effectiveFromMonthPeriodId, /:m1$/);
  assert.match(pendingUpgrade.disabledDetail, /next simulated month/);
  assert.equal(pendingProjection.investments.pendingModifiers.length, 1);
  assert.equal(pendingProjection.investments.pendingModifiers[0].upgradeId, 'upgrade-energy-efficiency');
  assert.equal(pendingProjection.investments.pendingModifiers[0].status, 'PENDING');
  assert.equal(pendingProjection.investments.pendingModifiers[0].effectiveBasisPoints, 5_000);
  assert.equal(pendingProjection.investments.activeModifiers.length, 0);

  // Historical entry and historical operating amounts are unchanged while pending.
  assert.equal(canonicalJSON(finance.getEntry('hist-ride')), historyEntryBefore);
  assert.equal(entryBusiness(finance.entryReadModel('hist-ride')), historyEntryBusinessBefore);
  const monthWhilePending = finance.getMonth(110);
  assert.equal(monthWhilePending.revenueMinorUnits, monthBefore.revenueMinorUnits);
  assert.equal(monthWhilePending.energyCostMinorUnits, monthBefore.energyCostMinorUnits);
  assert.equal(monthWhilePending.maintenanceCostMinorUnits, monthBefore.maintenanceCostMinorUnits);
  assert.equal(monthWhilePending.serviceCostMinorUnits, monthBefore.serviceCostMinorUnits);
  assert.equal(monthWhilePending.netCostMinorUnits, monthBefore.netCostMinorUnits);
  assert.equal(monthWhilePending.profitMinorUnits, monthBefore.profitMinorUnits);
  assert.equal(monthWhilePending.energyCostMinorUnits, 6_000, 'pending upgrade does not rewrite the existing ride line');

  // Still pending before next month start; active at exactly next month start.
  evolution.advanceTo(SMALL_MONTH - 1);
  assert.equal(evolution.pendingCostModifiers(SMALL_MONTH - 1).length, 1);
  assert.equal(evolution.activeCostModifiers(SMALL_MONTH - 1).length, 0);
  assert.equal(finance.activeCostScheduleVersion(), 'costs-sda-v1');
  evolution.advanceTo(SMALL_MONTH);
  assert.equal(evolution.pendingCostModifiers(SMALL_MONTH).length, 0);
  assert.equal(evolution.activeCostModifiers(SMALL_MONTH).length, 1);
  const derivedVersion = finance.activeCostScheduleVersion();
  assert.notEqual(derivedVersion, 'costs-sda-v1');
  assert.match(derivedVersion, /\+mod-/);
  assert.equal(finance.schedule(derivedVersion).energyRateMinorUnitsPerKm, 3_000);

  const activeProjection = service.read({ tick: SMALL_MONTH, months: 12 });
  const activeUpgrade = activeProjection.investments.upgrades.find((upgrade) => upgrade.upgradeId === 'upgrade-energy-efficiency');
  assert.equal(activeUpgrade.owned, true);
  assert.equal(activeUpgrade.state, 'OWNED');
  assert.equal(activeUpgrade.pending, false);
  assert.equal(activeUpgrade.modifierStatus, 'ACTIVE');
  assert.equal(activeUpgrade.disabledReason, 'ALREADY_OWNED');
  assert.equal(activeProjection.investments.pendingModifiers.length, 0);
  assert.equal(activeProjection.investments.activeModifiers.length, 1);

  // New cost line uses the derived schedule; historical entries/months remain byte-identical.
  const newRide = evolution.recordRideCost(rideInput('post-upgrade-ride', SMALL_MONTH + 10, {
    revenueMinorUnits: 500_000,
    plannedDistanceM: 1000,
    incidentCount: 0,
  }));
  assert.equal(newRide.status, 'RECORDED');
  const newEntry = finance.getEntry('post-upgrade-ride');
  const newEnergyLine = newEntry.lines.find((line) => line.category === 'ENERGY');
  const newMaintenanceLine = newEntry.lines.find((line) => line.category === 'MAINTENANCE');
  assert.equal(newEnergyLine.rateMinorUnits, 3_000);
  assert.equal(newEnergyLine.amountMinorUnits, 3_000);
  assert.match(newEnergyLine.costModelVersion, /energy-cost-v1\+energy-efficiency-modifier-v1/);
  assert.equal(newMaintenanceLine.rateMinorUnits, 4_500, 'unrelated category rate stays unchanged');
  assert.equal(canonicalJSON(finance.getEntry('hist-ride')), historyEntryBefore);
  assert.equal(entryBusiness(finance.entryReadModel('hist-ride')), historyEntryBusinessBefore);
  const oldMonthAfter = finance.getMonth(10);
  assert.equal(oldMonthAfter.energyCostMinorUnits, 6_000);
  assert.equal(oldMonthAfter.profitMinorUnits, monthBefore.profitMinorUnits);
  assert.equal(oldMonthAfter.netCostMinorUnits, monthBefore.netCostMinorUnits);
});

/* -------------------------------------------------------------------------- */
/* Accessible Company dialog, zero reads/listeners and confirmation flow      */
/* -------------------------------------------------------------------------- */

test('company-ui dialog is accessible, zero-read closed, <=10 Hz open, zero global listeners, with disabled reasons and explicit confirmation', () => {
  const rig = createUiRig({ initialCashMinorUnits: 20_000_000 });
  const { doc, host, port, service, wrapper, panel, finance, evolution, registry } = rig;
  assert.equal(doc.globalListenerAdds, 0);
  assert.ok(panel.trigger);
  assert.equal(panel.trigger.tagName, 'BUTTON');
  assert.equal(panel.trigger.getAttribute('type'), 'button');
  assert.equal(panel.trigger.textContent, COMPANY_PANEL_LABELS.TRIGGER);
  assert.equal(panel.trigger.getAttribute('data-panel-trigger'), 'company');
  assert.equal(doc.getElementById('company-trigger'), panel.trigger);

  // Closed panel: zero reads/renders and SKIPPED_CLOSED.
  const closedRefresh = panel.refresh(0);
  const closedUpdate = panel.update(0);
  const wrapperClosed = wrapper.refresh(0);
  const wrapperUpdate = wrapper.update(0);
  const closedWindow = wrapper.setWindowMonths(24);
  for (const outcome of [closedRefresh, closedUpdate, wrapperClosed, wrapperUpdate, closedWindow]) {
    assert.equal(outcome.code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
    assert.equal(outcome.reads, 0);
    assert.equal(outcome.renders, 0);
  }
  assert.equal(wrapperClosed.code, COMPANY_UI_CODES.SKIPPED_CLOSED);
  assert.equal(service.stats().reads, 0);
  assert.equal(wrapper.windowMonths, 12);
  assert.equal(doc.globalListenerAdds, 0);

  // Open through the native Company trigger.
  panel.trigger.click();
  assert.equal(panel.isOpen, true);
  assert.equal(host.active, panel);
  assert.equal(port.paused, true);
  assert.equal(panel.dialog.getAttribute('role'), 'dialog');
  assert.equal(panel.dialog.getAttribute('aria-modal'), 'true');
  const labelledBy = doc.getElementById(panel.dialog.getAttribute('aria-labelledby'));
  const describedBy = doc.getElementById(panel.dialog.getAttribute('aria-describedby'));
  assert.equal(labelledBy.textContent, COMPANY_PANEL_LABELS.TITLE);
  assert.ok(describedBy.textContent.length > 20);
  assert.equal(doc.activeElement, panel.closeButton, 'focus must move to Close on open');
  assert.equal(panel.dialog.hidden, false);
  assert.equal(panel.trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(
    collectElements(panel.dialog, (node) => node !== panel.dialog && node.getAttribute('role') === 'dialog').length,
    0,
    'exactly one dialog role in the panel',
  );
  assert.equal(doc.globalListenerAdds, 0);

  // Initial rendered read models: indicators, months, costs, catalogs, disabled reasons.
  const summary = doc.getElementById('company-summary');
  assert.equal(summary.getAttribute('data-history-scans'), '0');
  assert.equal(summary.getAttribute('data-xp-writes'), '0');
  assert.equal(summary.getAttribute('data-economy-writes'), '0');
  assert.equal(summary.getAttribute('data-profile-writes'), '0');
  assert.equal(summary.getAttribute('data-tariff-writes'), '0');
  assert.equal(summary.getAttribute('data-style-writes'), '0');
  assert.equal(summary.getAttribute('data-fleet-value-state'), 'UNAVAILABLE');
  assert.equal(summary.getAttribute('data-fleet-value-reason'), 'INITIAL_FLEET_ACQUISITION_BASIS_OPEN');
  assert.equal(summary.getAttribute('data-offer-catalog-version'), 'company-vehicle-offers-v1');
  assert.equal(summary.getAttribute('data-upgrade-catalog-version'), 'company-cost-upgrades-v1');
  assert.match(doc.getElementById('company-indicator-fleet-value').textContent, /initial fleet acquisition basis is open/);
  assert.match(doc.getElementById('company-indicator-level').textContent, /Company level: 1/);
  const monthRows = collectElements(doc.getElementById('company-table-months'), (node) => node.tagName === 'TR' && node.getAttribute('data-row-key'));
  assert.equal(monthRows.length, 1);
  assert.equal(monthRows[0].getAttribute('data-state'), 'NO_DATA');
  const monthPoints = collectElements(doc.getElementById('company-chart-months'), (node) => node.getAttribute('data-company-point'));
  assert.equal(monthPoints.length, 1);
  assert.equal(monthPoints[0].getAttribute('tabindex'), '0');
  assert.ok(monthPoints[0].getAttribute('aria-label'));
  const elapsedTable = doc.getElementById('company-table-months');
  assert.equal(collectElements(elapsedTable, (node) => node.tagName === 'CAPTION').length, 1);
  assert.ok(collectElements(elapsedTable, (node) => node.tagName === 'TH' && node.getAttribute('scope') === 'col').length >= 2);
  assert.ok(collectElements(elapsedTable, (node) => node.tagName === 'TH' && node.getAttribute('scope') === 'row').length >= 1);

  const costRows = collectElements(doc.getElementById('company-table-costs'), (node) => node.getAttribute('data-cost-category'));
  assert.equal(costRows.length, 7);
  assert.deepEqual(
    costRows.map((row) => row.getAttribute('data-cost-category')),
    COMPANY_COST_CATEGORY_LIST,
  );
  assert.equal(doc.getElementById('company-last-ride').getAttribute('data-state'), 'NO_DATA');
  assert.match(collectText(doc.getElementById('company-last-ride')), /no data \(NO_COSTED_RIDES\)/);
  const offerRows = collectElements(doc.getElementById('company-offers-list'), (node) => node.getAttribute('data-offer-id'));
  assert.equal(offerRows.length, 6);
  const upgradeRows = collectElements(doc.getElementById('company-upgrades-list'), (node) => node.getAttribute('data-upgrade-id'));
  assert.equal(upgradeRows.length, 5);
  assert.ok(collectText(panel.dialog).includes('company-vehicle-offers-v1'));
  assert.ok(collectText(panel.dialog).includes('company-cost-upgrades-v1'));

  // Disabled actions explain the real reason and never send an intent.
  const disabledAction = doc.getElementById('company-offer-action-offer-compact-club');
  assert.equal(disabledAction.disabled, true);
  assert.equal(disabledAction.getAttribute('data-disabled-reason'), 'LEVEL_REQUIRED');
  assert.equal(disabledAction.click(), null);
  const disabledReason = doc.getElementById('company-offer-reason-offer-compact-club');
  assert.equal(disabledReason.getAttribute('data-disabled-reason'), 'LEVEL_REQUIRED');
  assert.match(disabledReason.textContent, /Disabled action: LEVEL_REQUIRED — requires company level 2, current level 1/);
  assert.equal(collectText(panel.dialog).includes('Disabled action: LEVEL_REQUIRED'), true);
  assert.equal(service.stats().intents, 0);

  // Explicit confirmation cancel: arming does not mutate anything; cancel restores focus/action.
  const snapshotBefore = canonicalJSON(finance.snapshot());
  const evolutionBefore = businessFingerprint(finance, evolution, registry);
  const countsBefore = registry.counts();
  const actionButton = doc.getElementById('company-offer-action-offer-compact-city');
  const confirmGroup = doc.getElementById('company-offer-confirm-offer-compact-city');
  const confirmButton = doc.getElementById('company-offer-confirm-button-offer-compact-city');
  const cancelButton = doc.getElementById('company-offer-cancel-button-offer-compact-city');
  const row = doc.getElementById('company-offer-row-offer-compact-city');
  assert.equal(actionButton.disabled, false);
  assert.equal(confirmGroup.hidden, true);
  actionButton.click();
  assert.equal(confirmGroup.hidden, false);
  assert.equal(actionButton.hidden, true);
  assert.equal(row.getAttribute('data-confirm-armed'), 'true');
  assert.equal(doc.activeElement, confirmButton);
  assert.match(panel.status.textContent, /Confirmation required.*offer-compact-city/);
  assert.equal(service.stats().intents, 0);
  assert.equal(canonicalJSON(finance.snapshot()), snapshotBefore);
  assert.equal(businessFingerprint(finance, evolution, registry), evolutionBefore);
  assert.deepEqual(registry.counts(), countsBefore, 'arming must not mutate the fleet');
  cancelButton.click();
  assert.equal(confirmGroup.hidden, true);
  assert.equal(actionButton.hidden, false);
  assert.equal(row.getAttribute('data-confirm-armed'), 'false');
  assert.equal(doc.activeElement, actionButton);
  assert.match(panel.status.textContent, /Cancelled — no purchase was sent for offer-compact-city/);
  assert.equal(service.stats().intents, 0);
  assert.equal(canonicalJSON(finance.snapshot()), snapshotBefore);

  // Confirm accepted vehicle purchase through the real evolution/fleet port.
  actionButton.click();
  assert.equal(service.stats().intents, 0, 'arming again still sends nothing');
  confirmButton.click();
  assert.equal(service.stats().intents, 1);
  assert.equal(service.stats().refusals, 0);
  assert.equal(finance.totals().investmentWrites, 1);
  assert.equal(finance.totals().investmentsMinorUnits, 500_000);
  assert.equal(evolution.purchases().length, 1);
  assert.equal(evolution.purchases()[0].offerId, 'offer-compact-city');
  assert.equal(registry.counts().taxis, countsBefore.taxis + 1);
  const purchased = evolution.purchases()[0];
  assert.ok(rig.actorPort.actors.get(purchased.vehicleId));
  assert.ok(rig.actorPort.actors.get(purchased.vehicleId).route.path.length >= 2);
  const resultBox = doc.getElementById('company-action-result');
  assert.equal(resultBox.getAttribute('data-action-ok'), 'true');
  assert.equal(resultBox.getAttribute('data-action-code'), 'PURCHASED');
  assert.match(collectText(resultBox), /Accepted PURCHASED: Purchased offer-compact-city/);
  assert.match(panel.status.textContent, /PURCHASED/);
  assert.ok(isInside(panel.dialog, doc.activeElement), 'focus must remain in the dialog after action refresh');
  const ownedRow = doc.getElementById('company-offer-row-offer-compact-city');
  assert.equal(ownedRow.getAttribute('data-state'), 'OWNED');
  const ownedAction = doc.getElementById('company-offer-action-offer-compact-city');
  assert.equal(ownedAction.disabled, true);
  assert.equal(ownedAction.getAttribute('data-disabled-reason'), 'ALREADY_OWNED');
  assert.match(doc.getElementById('company-offer-reason-offer-compact-city').textContent, /ALREADY_OWNED/);
  assert.equal(summary.getAttribute('data-fleet-value-state'), 'UNAVAILABLE');
  assert.match(doc.getElementById('company-indicator-fleet-value').textContent, /owned purchases 5000 SDA across 1 vehicles/);

  // Confirm accepted cost upgrade -> PENDING next month visible before the effective tick.
  const upgradeAction = doc.getElementById('company-upgrade-action-upgrade-energy-efficiency');
  const upgradeConfirm = doc.getElementById('company-upgrade-confirm-button-upgrade-energy-efficiency');
  upgradeAction.click();
  assert.equal(service.stats().intents, 1);
  upgradeConfirm.click();
  assert.equal(service.stats().intents, 2);
  assert.equal(finance.totals().investmentWrites, 2);
  const pendingRow = doc.getElementById('company-upgrade-row-upgrade-energy-efficiency');
  assert.equal(pendingRow.getAttribute('data-state'), 'PENDING');
  assert.equal(pendingRow.getAttribute('data-pending'), 'true');
  assert.equal(doc.getElementById('company-upgrade-action-upgrade-energy-efficiency').disabled, true);
  assert.equal(
    doc.getElementById('company-upgrade-action-upgrade-energy-efficiency').getAttribute('data-disabled-reason'),
    'PENDING_NEXT_MONTH',
  );
  assert.match(collectText(pendingRow), /pending until the next simulated month/);
  assert.match(collectText(pendingRow), /effective from simulated month .*:m1/);
  const pendingBox = doc.getElementById('company-pending-modifiers');
  assert.equal(pendingBox.getAttribute('data-pending-count'), '1');
  assert.match(collectText(pendingBox), /Pending .*upgrade-energy-efficiency/);
  assert.match(collectText(doc.getElementById('company-action-result')), /Accepted UPGRADED: Upgraded upgrade-energy-efficiency/);
  assert.equal(finance.activeCostScheduleVersion(), 'costs-sda-v1');

  // Next simulated month activates the pending modifier on refresh.
  evolution.advanceTo(SMALL_MONTH);
  rig.clock.tick = SMALL_MONTH;
  const activeOutcome = panel.refresh(SMALL_MONTH);
  assert.ok(['REFRESHED', 'SKIPPED_UNCHANGED'].includes(activeOutcome.code), activeOutcome.code);
  const activeRow = doc.getElementById('company-upgrade-row-upgrade-energy-efficiency');
  assert.equal(activeRow.getAttribute('data-state'), 'OWNED');
  assert.equal(activeRow.getAttribute('data-pending'), 'false');
  assert.match(collectText(activeRow), /status ACTIVE/);
  assert.equal(doc.getElementById('company-pending-modifiers').getAttribute('data-pending-count'), '0');
  assert.notEqual(finance.activeCostScheduleVersion(), 'costs-sda-v1');

  // Open refresh gate: <=10 Hz (12 ticks). Establish an explicit tick baseline first.
  const baseline = panel.refresh(300);
  assert.ok(['REFRESHED', 'SKIPPED_UNCHANGED'].includes(baseline.code));
  const baselineCode = baseline.code;
  const readsBefore = service.stats().reads;
  const throttled = host.update(306);
  assert.equal(throttled.code, COMPANY_UI_CODES.SKIPPED_THROTTLED);
  assert.equal(throttled.reads, 0);
  assert.equal(service.stats().reads, readsBefore);
  const allowed = host.update(306 + COMPANY_UI_REFRESH_TICKS);
  assert.ok(['REFRESHED', 'SKIPPED_UNCHANGED'].includes(allowed.code), allowed.code);
  assert.equal(allowed.reads, 1);
  assert.equal(service.stats().reads, readsBefore + 1);
  assert.ok(baselineCode === 'REFRESHED' || baselineCode === 'SKIPPED_UNCHANGED');

  // 12/24 month selector refreshes through the same open-only path.
  const select = doc.getElementById('company-window-select');
  assert.equal(select.value, '12');
  select.value = '24';
  select.dispatchEvent('change');
  assert.equal(wrapper.windowMonths, 24);
  assert.equal(doc.getElementById('company-months-summary').getAttribute('data-window-months'), '24');

  // Tab / Shift+Tab stay trapped inside the dialog.
  host.handleKey('Tab', { shiftKey: false });
  assert.ok(isInside(panel.dialog, doc.activeElement));
  host.handleKey('Tab', { shiftKey: true });
  assert.ok(isInside(panel.dialog, doc.activeElement));

  // Escape closes through the host, restores focus and pause, closed stays zero-read.
  const readsBeforeEscape = service.stats().reads;
  host.handleKey('Escape', {});
  assert.equal(panel.isOpen, false);
  assert.equal(panel.lastCloseReason, PANEL_CLOSE_REASONS.ESCAPE);
  assert.equal(port.paused, false);
  assert.equal(panel.dialog.hidden, true);
  assert.equal(panel.trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(doc.activeElement, panel.trigger);
  const afterClose = panel.refresh(999);
  assert.equal(afterClose.code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(afterClose.reads, 0);
  assert.equal(afterClose.renders, 0);
  assert.equal(service.stats().reads, readsBeforeEscape);
  assert.equal(doc.globalListenerAdds, 0);
  assert.equal(wrapper.stats().historyScans, 0);
  assert.equal(wrapper.stats().xpWrites, 0);
  assert.equal(wrapper.stats().economyWrites, 0);
  assert.equal(wrapper.stats().globalListeners, 0);
  assert.equal(service.stats().historyScans, 0);
  assert.equal(service.stats().xpWrites, 0);
});

/* -------------------------------------------------------------------------- */
/* Real refusals and unchanged ledger/fleet                                   */
/* -------------------------------------------------------------------------- */

test('company-ui real refusals show closed code and detail, leave ledger/fleet unchanged and never invent offers', () => {
  const rig = createUiRig({
    initialCashMinorUnits: 20_000_000,
    fleetOverrides: { taxiCount: 30, civilianCount: 20 },
  });
  const { doc, host, port, service, wrapper, panel, finance, evolution, registry, actorPort } = rig;
  assert.equal(service.read({ tick: 0, months: 12 }).ok, true);
  // Reset read counter expectations: open fresh panel.
  panel.trigger.click();
  assert.equal(panel.isOpen, true);
  assert.equal(port.paused, true);
  const offerRow = doc.getElementById('company-offer-row-offer-compact-city');
  assert.equal(offerRow.getAttribute('data-state'), 'AVAILABLE');
  assert.equal(offerRow.getAttribute('data-action-enabled'), 'true');
  assert.equal(doc.getElementById('company-offer-action-offer-compact-city').disabled, false);

  const snapshotBefore = businessFingerprint(finance, evolution, registry);
  const countsBefore = registry.counts();
  const actorCallsBefore = actorPort.calls.length;
  const intentsBefore = service.stats().intents;

  // Real refusal through the confirmed UI action: registry is at 30-taxi capacity.
  doc.getElementById('company-offer-action-offer-compact-city').click();
  doc.getElementById('company-offer-confirm-button-offer-compact-city').click();
  assert.equal(service.stats().intents, intentsBefore + 1);
  assert.equal(service.stats().refusals, 1);
  const resultBox = doc.getElementById('company-action-result');
  assert.equal(resultBox.getAttribute('data-action-ok'), 'false');
  assert.equal(resultBox.getAttribute('data-action-code'), 'FLEET_CAPACITY');
  assert.equal(resultBox.getAttribute('data-action-reason'), 'FLEET_CAPACITY');
  assert.equal(resultBox.getAttribute('data-action-status'), 'REFUSED');
  assert.equal(resultBox.getAttribute('data-action-detail'), 'fleet taxi capacity 30 reached');
  const resultText = collectText(resultBox);
  assert.match(resultText, /Refused FLEET_CAPACITY: fleet taxi capacity 30 reached \(ledger and fleet unchanged\)/);
  assert.match(panel.status.textContent, /FLEET_CAPACITY/);
  assert.equal(businessFingerprint(finance, evolution, registry), snapshotBefore, 'refusal leaves ledger/investments/journal/fleet unchanged');
  assert.deepEqual(registry.counts(), countsBefore, 'refusal leaves the fleet registry unchanged');
  assert.equal(actorPort.calls.length, actorCallsBefore, 'refusal creates no orphan actor');
  assert.equal(finance.totals().investmentWrites, 0);
  assert.equal(doc.getElementById('company-offer-row-offer-compact-city').getAttribute('data-state'), 'AVAILABLE');

  // Direct service refusal with closed code + detail (LEVEL_REQUIRED) leaves everything unchanged.
  const levelRefusal = service.purchaseOffer({ offerId: 'offer-compact-pro' });
  assert.equal(levelRefusal.ok, false);
  assert.equal(levelRefusal.code, 'LEVEL_REQUIRED');
  assert.equal(levelRefusal.status, 'REFUSED');
  assert.equal(levelRefusal.detail, 'requires level 4, current level 1');
  assert.equal(levelRefusal.unchanged, true);
  assert.equal(businessFingerprint(finance, evolution, registry), snapshotBefore);
  assert.equal(registry.counts().taxis, countsBefore.taxis);
  assert.equal(service.stats().intents, intentsBefore + 2);
  assert.equal(service.stats().refusals, 2);

  // Refresh renders the refusal code and detail in the panel.
  const lastTick = panel.stats().lastOutcome && Number.isInteger(panel.stats().lastOutcome.tick)
    ? panel.stats().lastOutcome.tick
    : 0;
  panel.refresh(lastTick + COMPANY_UI_REFRESH_TICKS);
  const levelBox = doc.getElementById('company-action-result');
  assert.equal(levelBox.getAttribute('data-action-code'), 'LEVEL_REQUIRED');
  assert.match(collectText(levelBox), /Refused LEVEL_REQUIRED: requires level 4, current level 1/);
  assert.match(collectText(doc.getElementById('company-offer-row-offer-compact-pro')), /Disabled action: LEVEL_REQUIRED — requires company level 4, current level 1/);

  // Unknown offer/upgrade never invents catalog entries; returns real INVALID_OFFER refusal.
  const unknownOffer = service.purchaseOffer({ offerId: 'offer-not-in-catalog' });
  assert.equal(unknownOffer.ok, false);
  assert.equal(unknownOffer.code, 'INVALID_OFFER');
  assert.equal(unknownOffer.detail, 'unknown vehicle offer');
  const unknownUpgrade = service.purchaseUpgrade({ upgradeId: 'upgrade-not-in-catalog' });
  assert.equal(unknownUpgrade.ok, false);
  assert.equal(unknownUpgrade.code, 'INVALID_OFFER');
  assert.equal(unknownUpgrade.detail, 'unknown cost upgrade');
  assert.equal(businessFingerprint(finance, evolution, registry), snapshotBefore);

  // Invalid/missing ids produce closed INVALID_INPUT without side effects.
  const invalid = service.purchaseOffer({});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'INVALID_INPUT');
  assert.equal(typeof invalid.detail, 'string');
  assert.equal(businessFingerprint(finance, evolution, registry), snapshotBefore);

  host.handleKey('Escape', {});
  assert.equal(panel.isOpen, false);
  assert.equal(port.paused, false);
  assert.equal(wrapper.stats().historyScans, 0);
  assert.equal(doc.globalListenerAdds, 0);
});
