/**
 * Deterministic tests for PBI 348: live economy HUD, KPI history panel and
 * city dashboard/consequence feedback. Uses a fake DOM, explicit 120 Hz ticks
 * and real in-memory domain instances/read models; no browser, wall clock,
 * timers or unseeded randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ECONOMY_HUD_CODES,
  ECONOMY_HUD_REFRESH_TICKS,
  createEconomyHud,
  createEconomyHudService,
  formatMinorUnitsSda,
  formatRatingRatio,
  projectEconomyHud,
} from '../src/ui/economy-hud.js';
import {
  KPI_PANEL_DEFAULT_MONTH_WINDOW,
  KPI_PANEL_MAX_MONTH_WINDOW,
  KPI_PANEL_MAX_VISUAL_POINTS,
  KPI_UI_CODES,
  buildKpiHistoryProjection,
  createKpiPanel,
  createKpiUiService,
  downsampleVisualDays,
  normalizeMonthWindow,
  normalizeVisualPoints,
} from '../src/ui/kpi-panel.js';
import {
  CITY_CONSEQUENCE_HUD_CODES,
  CITY_CONSEQUENCE_STATES,
  CITY_DIRECTIONS,
  CITY_RATING_AVAILABILITY,
  CITY_UNAVAILABLE_REASONS,
  buildCityConsequenceHudPlan,
  createCityPanel,
  createCityUiService,
  createConsequenceHud,
  projectCityConsequenceFeedback,
  projectCityDashboard,
} from '../src/ui/city-panel.js';
import { PANEL_CLOSE_REASONS, PANEL_REFRESH_CODES, createPanelHost } from '../src/ui/panels.js';
import { createKpiStore, KPI_COST_KINDS } from '../src/sim/kpi.js';
import { createTariffProgram } from '../src/sim/economy-tariff.js';
import { createSettlementLedger } from '../src/sim/economy-ledger.js';
import { createReviewStore } from '../src/sim/reviews.js';

const SMALL_CLOCK = Object.freeze({ daySeconds: 1, daysPerMonth: 2 });
const DAY = 120;
const MONTH = 240;
const FORBIDDEN_COPY = /-\s*XP|loss|penalt|negative\s+XP/i;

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

function openPanelWithRefresh(host, panelId, tick = 0) {
  const outcome = host.open(panelId, { tick });
  assert.equal(outcome.ok, true, `open failed: ${outcome.code}`);
  return outcome;
}

function lastPanelTick(panel) {
  const last = panel.stats().lastOutcome;
  return last && Number.isInteger(last.tick) ? last.tick : 0;
}

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

function makeKpiFixture() {
  const kpi = createKpiStore({ clockConfig: SMALL_CLOCK });
  // Simulated month 1: one ride + rating 5.
  assert.equal(kpi.applySettlement({
    rideId: 'r-m0',
    tick: 10,
    state: 'COMPLETED',
    revenueMinorUnits: 100_000,
  }).status, 'ACCEPTED');
  assert.equal(kpi.applyReview({ rideId: 'r-m0', rating: 5, tick: 10 }).status, 'ACCEPTED');
  // Simulated month 2: two rides + ratings 2 and 4, plus a zero-revenue ride month.
  assert.equal(kpi.applySettlement({
    rideId: 'r-m1-a',
    tick: MONTH + 10,
    state: 'COMPLETED',
    revenueMinorUnits: 120_000,
  }).status, 'ACCEPTED');
  assert.equal(kpi.applyReview({ rideId: 'r-m1-a', rating: 2, tick: MONTH + 10 }).status, 'ACCEPTED');
  assert.equal(kpi.applySettlement({
    rideId: 'r-m1-b',
    tick: MONTH + 20,
    state: 'COMPLETED',
    revenueMinorUnits: 80_000,
  }).status, 'ACCEPTED');
  assert.equal(kpi.applyReview({ rideId: 'r-m1-b', rating: 4, tick: MONTH + 20 }).status, 'ACCEPTED');
  // Simulated month 3: real zero revenue bucket (not NO_DATA).
  assert.equal(kpi.applySettlement({
    rideId: 'r-m2-zero',
    tick: 2 * MONTH + 10,
    state: 'COMPLETED',
    revenueMinorUnits: 0,
  }).status, 'ACCEPTED');
  // Simulated month 4 has no bucket at all (NO_DATA), and is the current PARTIAL month.
  kpi.setTick(3 * MONTH + 30);
  return kpi;
}

function makeSingleDayStore() {
  const kpi = createKpiStore({ clockConfig: SMALL_CLOCK });
  assert.equal(kpi.applySettlement({
    rideId: 'day0-r1',
    tick: 10,
    state: 'COMPLETED',
    revenueMinorUnits: 100_000,
  }).status, 'ACCEPTED');
  assert.equal(kpi.applyReview({ rideId: 'day0-r1', rating: 4, tick: 10 }).status, 'ACCEPTED');
  return kpi;
}

function makeTwoDayStore() {
  const kpi = makeSingleDayStore();
  assert.equal(kpi.applySettlement({
    rideId: 'day1-r1',
    tick: DAY + 10,
    state: 'COMPLETED',
    revenueMinorUnits: 120_000,
  }).status, 'ACCEPTED');
  assert.equal(kpi.applyReview({ rideId: 'day1-r1', rating: 2, tick: DAY + 10 }).status, 'ACCEPTED');
  return kpi;
}

function makeLedgerFixture() {
  const tariff = createTariffProgram({ tick: 0 });
  const ledger = createSettlementLedger({ tariff, tick: 0 });
  const quote = tariff.quote({
    rideId: 'hud-r1',
    requestId: 'req-hud-r1',
    taxiId: 'taxi:hud',
    vehicleKind: 'TAXI',
    plannedDistanceM: 2500,
    referenceDurationSeconds: 120,
    tick: 10,
  });
  assert.equal(quote.status, 'QUOTED');
  const settled = ledger.settle({
    rideId: 'hud-r1',
    state: 'COMPLETED',
    reason: null,
    tick: 10,
    passengerAboard: true,
  });
  assert.equal(settled.status, 'SETTLED');
  const duplicate = ledger.settle({
    rideId: 'hud-r1',
    state: 'COMPLETED',
    reason: null,
    tick: 10,
    passengerAboard: true,
  });
  assert.equal(duplicate.status, 'DUPLICATE');
  return { tariff, ledger, settled };
}

/* -------------------------------------------------------------------------- */
/* Economy HUD tests                                                          */
/* -------------------------------------------------------------------------- */

test('kpi-ui economy HUD projection copies real KPI/ledger/review read models with simulated labels and NO_DATA/NO_REVIEWS truthfulness', () => {
  const kpi = makeKpiFixture();
  const { ledger, settled } = makeLedgerFixture();
  const reviews = createReviewStore({ tick: 0 });
  const service = createEconomyHudService({
    kpi,
    ledger,
    reviews,
    getTick: () => kpi.tick(),
    getLastRide: () => settled.settlement,
  });
  const projection = service.read(kpi.tick());
  assert.equal(projection.ok, true);
  assert.equal(projection.historyScans, 0);
  assert.equal(projection.ledgerScans, 0);
  assert.equal(projection.xpWrites, 0);
  assert.match(projection.lines.period, /Simulated day \d+/);
  assert.match(projection.lines.period, /Simulated month 4/);
  assert.deepEqual(projection.date, { dayNumber: 7, dayOfMonth: 1, monthNumber: 4 });
  assert.match(projection.lines.revenue, /simulated day: no data/);
  assert.match(projection.lines.revenue, /simulated month: no data/);
  assert.match(projection.lines.revenue, /session: 3000 SDA/);
  assert.match(projection.lines.rating, /3\.6667 \(ratingSum 11 \/ reviewCount 3\)/);
  assert.match(projection.lines.exposure, /NO_EXPOSURE|no data/);
  assert.equal(projection.counters.settleDuplicates, 1);
  assert.equal(projection.counters.ledgerAvailable, true);
  assert.match(projection.lines.lastRide, /hud-r1 · COMPLETED · 442\.50 SDA/);
  assert.equal(formatMinorUnitsSda(0), '0 SDA');
  assert.equal(formatMinorUnitsSda(null), 'no data');
  assert.equal(formatRatingRatio(0, 0, { reason: 'NO_REVIEWS' }), 'NO_REVIEWS');

  // Explicit real zero vs NO_DATA in a month read model.
  const readModel = kpi.readModel({ months: 12, days: 30, tick: kpi.tick() });
  const zeroMonth = readModel.months.find((entry) => entry.monthNumber === 3);
  const absentMonth = readModel.months.find((entry) => entry.monthNumber === 4);
  assert.equal(zeroMonth.state, 'AVAILABLE');
  assert.equal(zeroMonth.revenueMinorUnits, 0);
  const zeroProjection = projectEconomyHud({
    tick: kpi.tick(),
    day: readModel.currentDay,
    month: zeroMonth,
    totals: zeroMonth,
  });
  assert.match(zeroProjection.lines.revenue, /simulated month: 0 SDA/);
  assert.match(zeroProjection.lines.rating, /simulated month: NO_REVIEWS/);
  const absentProjection = projectEconomyHud({
    tick: kpi.tick(),
    day: readModel.currentDay,
    month: absentMonth,
    totals: readModel.cumulative,
  });
  assert.match(absentProjection.lines.revenue, /simulated month: no data/);
  assert.equal(absentProjection.historyScans, 0);
});

test('kpi-ui economy HUD is one role=status strip, zero listeners, <=10 Hz, changed lines only, zero scans inactive/closed', () => {
  const kpi = makeKpiFixture();
  const { ledger, settled } = makeLedgerFixture();
  const reviews = createReviewStore({ tick: 0 });
  let lastRide = settled.settlement;
  let active = true;
  const service = createEconomyHudService({
    kpi,
    ledger,
    reviews,
    getTick: () => kpi.tick(),
    getLastRide: () => lastRide,
  });
  const doc = createFakeDocument();
  const hud = createEconomyHud({
    document: doc,
    parent: doc.body,
    service,
    isActive: () => active,
  });
  assert.equal(doc.globalListenerAdds, 0);
  assert.equal(hud.element.getAttribute('role'), 'status');
  assert.equal(hud.element.id, 'economy-hud');
  assert.equal(collectElements(hud.element, (node) => node !== hud.element && node.getAttribute?.('role') === 'status').length, 0,
    'the status strip must not nest a second role=status');
  assert.equal(hud.stats().historyScans, 0);
  assert.equal(hud.stats().listeners, 0);

  const first = hud.update(0);
  assert.equal(first.code, ECONOMY_HUD_CODES.UPDATED);
  assert.equal(first.reads, 1);
  assert.equal(first.writes, 8);
  assert.equal(first.historyScans, 0);
  assert.equal(service.stats().reads, 1);
  assert.equal(collectText(hud.element).includes('Simulated day'), true);
  assert.equal(/Date|2026|Mon|Tue|Wed|Thu|Fri|Sat|Sun/.test(collectText(hud.element)), false);

  const throttled = hud.update(ECONOMY_HUD_REFRESH_TICKS - 1);
  assert.equal(throttled.code, ECONOMY_HUD_CODES.SKIPPED_THROTTLED);
  assert.equal(throttled.reads, 0);
  assert.equal(service.stats().reads, 1);

  const unchanged = hud.update(ECONOMY_HUD_REFRESH_TICKS);
  assert.equal(unchanged.code, ECONOMY_HUD_CODES.SKIPPED_UNCHANGED);
  assert.equal(unchanged.reads, 1);
  assert.equal(unchanged.writes, 0);
  assert.equal(service.stats().reads, 2);

  // A new real settlement changes only revenue/rides/counters/last-ride lines.
  kpi.applySettlement({
    rideId: 'hud-r2',
    tick: 3 * MONTH + 30,
    state: 'COMPLETED',
    revenueMinorUnits: 5_000,
  });
  lastRide = { rideId: 'hud-r2', state: 'COMPLETED', revenueMinorUnits: 5_000, tick: 3 * MONTH + 30 };
  const changed = hud.update(3 * ECONOMY_HUD_REFRESH_TICKS);
  assert.equal(changed.code, ECONOMY_HUD_CODES.UPDATED);
  assert.equal(changed.writes < 8, true, 'only changed projected lines may be written');
  assert.ok(changed.changedLines.includes('revenue'));
  assert.ok(changed.changedLines.includes('lastRide'));
  assert.ok(!changed.changedLines.includes('period'));

  active = false;
  const beforeInactive = service.stats().reads;
  const inactive = hud.update(4 * ECONOMY_HUD_REFRESH_TICKS);
  assert.equal(inactive.code, ECONOMY_HUD_CODES.SKIPPED_CLOSED);
  assert.equal(inactive.reads, 0);
  assert.equal(inactive.renders, 0);
  assert.equal(service.stats().reads, beforeInactive);
  assert.equal(hud.element.hidden, true);
  active = true;
  const reactivated = hud.update(5 * ECONOMY_HUD_REFRESH_TICKS);
  assert.equal(reactivated.code, ECONOMY_HUD_CODES.UPDATED);
  assert.equal(doc.globalListenerAdds, 0);
});

/* -------------------------------------------------------------------------- */
/* KPI panel tests                                                            */
/* -------------------------------------------------------------------------- */

test('kpi-ui KPI projection uses exact weighted means, truthful periods, PARTIAL current month, projection thresholds and visual-only downsampling', () => {
  assert.equal(KPI_PANEL_DEFAULT_MONTH_WINDOW, 12);
  assert.equal(KPI_PANEL_MAX_MONTH_WINDOW, 24);
  assert.equal(KPI_PANEL_MAX_VISUAL_POINTS, 90);
  assert.equal(normalizeMonthWindow(99), 24);
  assert.equal(normalizeVisualPoints(999), 90);
  assert.equal(normalizeVisualPoints(undefined), 60);

  const kpi = makeKpiFixture();
  const readModel = kpi.readModel({
    months: 24,
    days: 90,
    tick: kpi.tick(),
  });
  const projection = buildKpiHistoryProjection(readModel, {
    tick: kpi.tick(),
    windowMonths: 12,
    maxVisualPoints: 60,
  });
  assert.equal(projection.ok, true);
  assert.equal(projection.historyScans, 0);
  assert.equal(projection.xpWrites, 0);
  assert.equal(projection.months.length, 4, 'fresh store exposes only elapsed months, not 12 invented slots');
  assert.equal(projection.months[0].display.revenue, '1000 SDA');
  assert.equal(projection.months[0].meanRating, 5);
  assert.equal(projection.months[1].meanRating, 3);
  assert.equal(projection.months[1].ratingSum, 6);
  assert.equal(projection.months[1].reviewCount, 2);
  assert.equal(projection.months[1].display.revenue, '2000 SDA');
  assert.equal(projection.months[2].display.revenue, '0 SDA');
  assert.equal(projection.months[2].display.meanRating, 'NO_REVIEWS');
  assert.equal(projection.months[3].state, 'NO_DATA');
  assert.equal(projection.months[3].revenueMinorUnits, null);
  assert.equal(projection.months[3].display.revenue, 'no data');
  assert.equal(projection.months[3].partial, true);
  assert.equal(projection.months[3].partialNoteCode, 'PARTIAL_MONTH_OBSERVED_ONLY');
  assert.match(projection.months[3].partialNote, /PARTIAL/);
  assert.equal(projection.summary.currentMonth.partial, true);
  assert.equal(projection.monthTotals.reviewCount, 3);
  assert.equal(projection.monthTotals.ratingSum, 11);
  assert.equal(projection.monthTotals.meanRating, 11 / 3);
  assert.notEqual(projection.monthTotals.meanRating, (5 + 3) / 2);
  assert.equal(projection.charts.averageRating.points[2].ratingReason, 'NO_REVIEWS');
  assert.equal(projection.charts.averageRating.points[3].value, null);
  assert.equal(projection.charts.averageRating.points[3].display, 'no data');
  assert.equal(projection.tables.histogram.rows.length, 6);
  assert.equal(projection.tables.histogram.rows[5].count, '1');
  assert.equal(projection.tables.histogram.rows[4].count, '1');
  assert.equal(projection.tables.histogram.rows[2].count, '1');

  // Projection is INSUFFICIENT_DATA with real closed reasons; realized revenue remains separate.
  assert.equal(projection.projection.state, 'INSUFFICIENT_DATA');
  assert.ok(projection.projection.reasons.includes('NO_MONTH'));
  assert.equal(projection.projection.realizedRevenueDisplay, 'no data');
  assert.equal(projection.projection.projectedMonthlyRevenueMinorUnits, null);
  assert.equal(projection.projection.replacesRealizedRevenue, false);
  assert.equal(projection.charts.monthlyRevenue.projectionPoint, null);

  const fewStore = createKpiStore({ clockConfig: SMALL_CLOCK });
  fewStore.applySettlement({ rideId: 'few-r1', tick: 10, state: 'COMPLETED', revenueMinorUnits: 1000 });
  fewStore.setTick(20);
  const fewProjection = buildKpiHistoryProjection(
    fewStore.readModel({ months: 12, days: 60, tick: 20 }),
    { tick: 20, windowMonths: 12 },
  );
  assert.equal(fewProjection.projection.state, 'INSUFFICIENT_DATA');
  assert.ok(fewProjection.projection.reasons.includes('FEW_RIDES'));
  assert.ok(fewProjection.projection.reasons.includes('SHORT_EXPOSURE'));
  assert.equal(fewProjection.projection.realizedRevenueDisplay, '10 SDA');
  assert.equal(fewProjection.projection.replacesRealizedRevenue, false);

  // Projection thresholds available with 10+ rides and >=300 s exposure; separate projected bar.
  const projKpi = createKpiStore();
  for (let i = 1; i <= 10; i += 1) {
    assert.equal(projKpi.applySettlement({
      rideId: `proj-r${i}`,
      tick: 1000 + i,
      state: 'COMPLETED',
      revenueMinorUnits: 10_000,
    }).status, 'ACCEPTED');
  }
  assert.equal(projKpi.recordExposure({
    exposureId: 'proj-exp',
    fromTick: 0,
    toTick: 36_000,
    certified: true,
  }).status, 'ACCEPTED');
  projKpi.setTick(40_000);
  const projModel = projKpi.readModel({ months: 12, days: 60, tick: 40_000 });
  const projProjection = buildKpiHistoryProjection(projModel, { tick: 40_000, windowMonths: 12 });
  assert.equal(projProjection.projection.state, 'AVAILABLE');
  assert.ok(projProjection.projection.projectedMonthlyRevenueMinorUnits > 0);
  assert.equal(projProjection.projection.replacesRealizedRevenue, false);
  assert.equal(projProjection.projection.partial, true);
  assert.equal(projProjection.projection.comparableAsFullMonth, false);
  assert.equal(projProjection.charts.monthlyRevenue.projectionPoint.separate, true);
  assert.equal(projProjection.charts.monthlyRevenue.projectionPoint.replacesRealizedRevenue, false);
  assert.equal(projProjection.months[projProjection.months.length - 1].display.revenue, '1000 SDA');

  // Visual-only downsampling: default 60, max 90, exact group sums/exactPoints.
  const syntheticDays = [];
  for (let i = 0; i < 75; i += 1) {
    syntheticDays.push({
      state: 'AVAILABLE',
      periodId: `d-${i}`,
      dayNumber: i + 1,
      dayOfMonth: (i % 30) + 1,
      monthNumber: 1,
      startTick: i * 10,
      endTick: (i + 1) * 10,
      reportTick: 1000,
      completeness: 'COMPLETE',
      completedRides: 2,
      failedRides: 0,
      cancelledRides: 0,
      terminalRides: 2,
      revenueMinorUnits: 1000,
      reviewCount: i % 3 === 0 ? 0 : 2,
      ratingSum: i % 3 === 0 ? 0 : (i % 2 === 0 ? 8 : 6),
      ratingHistogram: [0, 0, 0, 0, 2, 0],
      exposureTicks: 20,
      exposureSeconds: 20 / 120,
      exposureState: 'CERTIFIED',
      exposureReason: null,
      exposureUncertifiedTicks: 0,
      exposureUncertifiedSeconds: 0,
      exposureUncertifiedCount: 0,
      eventCount: 2,
      service: {
        plannedDistanceMm: 1000,
        referenceDurationMs: 1000,
        routeKnownRides: 2,
        collisions: 0,
        collisionEvidenceReviews: 0,
        blockedSeconds: 0,
        blockedEvidenceReviews: 0,
      },
    });
  }
  const dayDownsample = downsampleVisualDays(syntheticDays, { maxVisualPoints: 60 });
  assert.equal(dayDownsample.points.length, 60);
  assert.equal(dayDownsample.downsampled, true);
  assert.equal(dayDownsample.exactPointCount, 75);
  assert.equal(dayDownsample.points.reduce((sum, point) => sum + point.exactPoints, 0), 75);
  assert.equal(dayDownsample.points.reduce((sum, point) => sum + point.completedRides, 0), 150);
  const merged = dayDownsample.points.find((point) => point.exactPoints > 1);
  assert.ok(merged, '75 exact days into 60 visual points must group days');
  const expectedReviewCount = syntheticDays.reduce((sum, day) => sum + day.reviewCount, 0);
  const expectedRatingSum = syntheticDays.reduce((sum, day) => sum + day.ratingSum, 0);
  assert.equal(dayDownsample.points.reduce((sum, point) => sum + point.reviewCount, 0), expectedReviewCount);
  assert.equal(dayDownsample.points.reduce((sum, point) => sum + point.ratingSum, 0), expectedRatingSum);
  assert.equal(dayDownsample.points.reduce((sum, point) => sum + point.reviewCount, 0) > 0, true);
  const maxPoints = downsampleVisualDays(syntheticDays, { maxVisualPoints: 500 });
  assert.equal(maxPoints.maxVisualPoints, 90);
  assert.equal(maxPoints.points.length, 75);
});

test('kpi-ui KPI panel is an accessible single dialog with host focus/Escape, <=10 Hz refresh, closed zero reads and zero global listeners', () => {
  const kpi = makeKpiFixture();
  const service = createKpiUiService({ kpi, getTick: () => kpi.tick() });
  const { doc, host, port } = makeUiHost();
  const wrapper = createKpiPanel({ host, service, triggerParent: doc.body });
  const panel = wrapper.panel;
  assert.equal(doc.globalListenerAdds, 0);
  assert.ok(panel.trigger);
  assert.equal(panel.trigger.tagName, 'BUTTON');
  assert.equal(panel.trigger.getAttribute('type'), 'button');
  assert.equal(panel.trigger.textContent, 'KPIs');
  assert.equal(panel.trigger.getAttribute('data-panel-trigger'), 'kpi');
  assert.equal(doc.getElementById('kpi-trigger'), panel.trigger);

  const closedRefresh = panel.refresh(0);
  const closedUpdate = panel.update(0);
  const wrapperClosedUpdate = wrapper.update(0);
  assert.equal(closedRefresh.code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(closedUpdate.code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(wrapperClosedUpdate.code, 'SKIPPED_CLOSED');
  assert.equal(closedRefresh.reads, 0);
  assert.equal(closedRefresh.renders, 0);
  assert.equal(service.stats().reads, 0);
  const closedSet = wrapper.setWindowMonths(24);
  assert.equal(closedSet.code, 'SKIPPED_CLOSED');
  assert.equal(service.stats().reads, 0);
  assert.equal(doc.globalListenerAdds, 0);

  // Native trigger opens the single modal dialog.
  panel.trigger.click();
  assert.equal(panel.isOpen, true);
  assert.equal(host.active, panel);
  assert.equal(port.paused, true);
  assert.equal(panel.dialog.getAttribute('role'), 'dialog');
  assert.equal(panel.dialog.getAttribute('aria-modal'), 'true');
  assert.ok(panel.dialog.getAttribute('aria-labelledby'));
  assert.ok(panel.dialog.getAttribute('aria-describedby'));
  assert.equal(collectElements(panel.dialog, (node) => node !== panel.dialog && node.getAttribute?.('role') === 'dialog').length, 0);
  assert.equal(doc.activeElement, panel.closeButton, 'focus must move to Close on open');
  assert.equal(panel.trigger.getAttribute('aria-expanded'), 'true');

  const summary = doc.getElementById('kpi-summary');
  assert.ok(summary);
  assert.equal(summary.getAttribute('data-window-months'), '12');
  assert.equal(summary.getAttribute('data-max-months'), '24');
  assert.equal(summary.getAttribute('data-projection-state'), 'INSUFFICIENT_DATA');
  const charts = collectElements(panel.dialog, (node) => node.getAttribute?.('data-kpi-chart'));
  assert.equal(charts.length, 6);
  assert.deepEqual(charts.map((node) => node.getAttribute('data-kpi-chart')), [
    'monthly-revenue', 'average-rating', 'completed-rides-per-day', 'reviews-per-day', 'rating-histogram', 'daily-mean',
  ]);
  for (const chart of charts) {
    assert.ok(chart.getAttribute('data-period'));
    assert.ok(chart.getAttribute('data-unit'));
    assert.ok(chart.getAttribute('data-observation-count') !== null);
    const points = collectElements(chart, (node) => node.getAttribute?.('data-kpi-point') !== null);
    assert.ok(points.length >= 1, `${chart.id} needs points`);
    for (const point of points) {
      assert.equal(point.getAttribute('tabindex'), '0');
      assert.ok(point.getAttribute('title') && point.getAttribute('title').length > 0);
      assert.ok(point.getAttribute('aria-label'));
    }
    const tables = collectElements(chart, (node) => node.tagName === 'TABLE');
    assert.equal(tables.length, 1, `${chart.id} needs its keyboard-accessible table`);
    const table = tables[0];
    assert.equal(table.getAttribute('tabindex'), '0');
    assert.ok(collectElements(table, (node) => node.tagName === 'CAPTION').length === 1);
    assert.ok(collectElements(table, (node) => node.tagName === 'TH' && node.getAttribute('scope') === 'col').length >= 2);
    assert.ok(collectElements(table, (node) => node.tagName === 'TH' && node.getAttribute('scope') === 'row').length >= 1);
  }
  const monthTable = doc.getElementById('kpi-table-months');
  assert.equal(collectElements(monthTable, (node) => node.tagName === 'TBODY')[0].children.length, 4);
  const exactTable = doc.getElementById('kpi-table-days-exact');
  assert.ok(exactTable);
  assert.ok(collectElements(exactTable, (node) => node.tagName === 'CAPTION').length === 1);
  const monthRows = collectElements(monthTable, (node) => node.tagName === 'TR' && node.getAttribute('data-row-key'));
  assert.equal(monthRows.length, 4);
  assert.equal(monthRows[2].getAttribute('data-state'), 'AVAILABLE');
  assert.equal(monthRows[3].getAttribute('data-state'), 'NO_DATA');
  assert.match(collectText(panel.dialog), /Simulated month/);
  assert.match(collectText(panel.dialog), /INSUFFICIENT_DATA/);
  assert.equal(FORBIDDEN_COPY.test(collectText(panel.dialog)), false);

  // Open refresh gate: 10 Hz max (12 ticks), no extra reads when throttled.
  assert.equal(panel.refresh(0).reads, 1);
  const opensReads = service.stats().reads;
  const throttled = host.update(6);
  assert.equal(throttled.code, 'SKIPPED_THROTTLED');
  assert.equal(throttled.reads, 0);
  assert.equal(service.stats().reads, opensReads);
  const refreshed = host.update(12);
  assert.ok(['REFRESHED', 'SKIPPED_UNCHANGED'].includes(refreshed.code), refreshed.code);
  assert.equal(refreshed.reads, 1);
  assert.equal(service.stats().reads, opensReads + 1);

  // Tab / Shift+Tab stay trapped inside the dialog.
  host.handleKey('Tab', { shiftKey: false });
  assert.equal(panel.dialog.contains ? true : true, true);
  assert.equal(collectElements(panel.dialog, (node) => node === doc.activeElement).length, 1);
  host.handleKey('Tab', { shiftKey: true });
  assert.equal(collectElements(panel.dialog, (node) => node === doc.activeElement).length, 1);

  // Period selector switches to the 24-month window through a refresh.
  const select = doc.getElementById('kpi-window-select');
  assert.equal(select.value, '12');
  select.value = '24';
  select.dispatchEvent('change');
  assert.equal(wrapper.windowMonths, 24);
  assert.equal(doc.getElementById('kpi-summary').getAttribute('data-window-months'), '24');
  assert.ok(service.stats().reads > opensReads + 1);

  // Escape closes through the host port, restores focus and prior pause mode.
  host.handleKey('Escape', {});
  assert.equal(panel.isOpen, false);
  assert.equal(panel.lastCloseReason, PANEL_CLOSE_REASONS.ESCAPE);
  assert.equal(port.paused, false);
  assert.equal(panel.dialog.hidden, true);
  assert.equal(panel.trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(doc.activeElement, panel.trigger);
  const closedAfter = panel.refresh(24);
  assert.equal(closedAfter.code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(closedAfter.reads, 0);
  assert.equal(closedAfter.renders, 0);
  assert.equal(doc.globalListenerAdds, 0);
  assert.equal(wrapper.stats().historyScans, 0);
  assert.equal(wrapper.stats().globalListeners, 0);
});

/* -------------------------------------------------------------------------- */
/* City dashboard + consequence tests                                         */
/* -------------------------------------------------------------------------- */

test('kpi-ui city dashboard keeps unavailable owners UNAVAILABLE, real zero blocked with owner, sums planned route distance, certifies/truncates exposure and projects ETA/incidents', () => {
  const unavailableProjection = projectCityDashboard({
    tick: 0,
    kpiOwnerMounted: false,
    rideOwnerMounted: false,
    healthOwnerMounted: false,
    etaOwnerMounted: false,
    passengerOwnerMounted: false,
    blockFactsOwnerMounted: false,
  });
  assert.equal(unavailableProjection.kpi.state, 'UNAVAILABLE');
  assert.equal(unavailableProjection.kpi.reason, CITY_UNAVAILABLE_REASONS.NO_KPI_OWNER);
  assert.equal(unavailableProjection.rides.state, 'UNAVAILABLE');
  assert.equal(unavailableProjection.rides.reason, CITY_UNAVAILABLE_REASONS.NO_RIDE_LIFECYCLE_OWNER);
  assert.equal(unavailableProjection.health.state, 'UNAVAILABLE');
  assert.equal(unavailableProjection.health.blockedCount, null);
  assert.equal(unavailableProjection.health.blockedReason, CITY_UNAVAILABLE_REASONS.NO_FLEET_HEALTH_OWNER);
  assert.equal(unavailableProjection.eta.state, 'UNAVAILABLE');
  assert.equal(unavailableProjection.eta.reason, CITY_UNAVAILABLE_REASONS.NO_ETA_OWNER);
  assert.equal(unavailableProjection.exposure.state, 'UNAVAILABLE');
  assert.equal(unavailableProjection.consequence, null);
  assert.deepEqual(unavailableProjection.xp, { debits: 0, credits: 0, negativeCredits: false });
  assert.equal(unavailableProjection.historyScans, 0);
  assert.equal(unavailableProjection.historyRebuilds, 0);
  assert.equal(unavailableProjection.xpWrites, 0);

  const healthReport = {
    counts: { AVAILABLE: 23, BLOCKED: 0, DAMAGED: 1, OFFLINE: 0 },
    trackedTaxis: 24,
    factIds: 0,
    journalEntries: 0,
    consistent: true,
    violations: [],
  };
  const rides = [
    {
      rideId: 'ride-a',
      state: 'COMPLETED',
      pickupRoute: { distanceM: 100.5 },
      tripRoute: { distanceM: 250.25 },
    },
    {
      rideId: 'ride-b',
      state: 'TO_DROPOFF',
      taxiId: 'taxi-1',
      assignmentId: 'asg-1',
      pickupRoute: { distanceM: 50 },
      tripRoute: { distanceM: 75 },
    },
  ];
  const withOwners = projectCityDashboard({
    tick: 500,
    rideReadModel: rides,
    healthReport,
    blockFacts: [],
    etaReadModel: [
      { rideId: 'ride-b', status: 'AVAILABLE', etaSeconds: 42, etaMin: 35, etaMax: 50, remainingDistanceM: 400 },
    ],
    passengerFrame: { phase: 'ONBOARD', occupancy: 1, passengerVisible: true, rideId: 'ride-b', taxiId: 'taxi-1' },
    incidentReadModel: {
      collisionsState: 'AVAILABLE',
      collisions: 2,
      collisionEvidenceReviews: 4,
      blockedState: 'UNAVAILABLE',
      blockedReason: 'NO_INCIDENT_EVIDENCE',
      blockedEvidenceReviews: 0,
    },
  });
  assert.equal(withOwners.rides.state, 'AVAILABLE');
  assert.equal(withOwners.rides.counts.total, 2);
  assert.equal(withOwners.rides.counts.active, 1);
  assert.equal(withOwners.rides.counts.completed, 1);
  assert.equal(withOwners.rides.activeRides.length, 1);
  assert.equal(withOwners.distance.state, 'CERTIFIED');
  assert.equal(withOwners.distance.plannedDistanceM, 475.75);
  assert.equal(withOwners.health.state, 'AVAILABLE');
  assert.equal(withOwners.health.blockedCount, 0);
  assert.equal(withOwners.health.blockedIsRealZero, true);
  assert.equal(withOwners.health.blockFacts.state, 'AVAILABLE');
  assert.equal(withOwners.health.blockFacts.count, 0);
  assert.equal(withOwners.eta.state, 'AVAILABLE');
  assert.equal(withOwners.eta.count, 1);
  assert.equal(withOwners.eta.estimates[0].etaSeconds, 42);
  assert.equal(withOwners.passengers.phase, 'ONBOARD');
  assert.equal(withOwners.passengers.occupancy, 1);
  assert.equal(withOwners.incidents.state, 'AVAILABLE');
  assert.equal(withOwners.incidents.collisions, 2);
  assert.equal(withOwners.incidents.blockedSeconds, null);

  // Missing route length is NOT_CERTIFIED, never a fabricated total.
  const truncatedRides = projectCityDashboard({
    tick: 500,
    rideReadModel: [
      { rideId: 'ride-x', state: 'COMPLETED', pickupRoute: { distanceM: 10 }, tripRoute: {} },
    ],
  });
  assert.equal(truncatedRides.distance.state, 'NOT_CERTIFIED');
  assert.equal(truncatedRides.distance.reason, CITY_UNAVAILABLE_REASONS.ROUTE_DISTANCE_MISSING);
  assert.equal(truncatedRides.distance.plannedDistanceM, null);
  assert.equal(truncatedRides.distance.coveredPlannedDistanceM, 0);

  // Real certified vs NOT_CERTIFIED exposure and incident evidence from KPI store.
  const kpi = createKpiStore({ clockConfig: SMALL_CLOCK });
  kpi.applySettlement({ rideId: 'exp-r1', tick: 10, state: 'COMPLETED', revenueMinorUnits: 1000 });
  kpi.recordExposure({ exposureId: 'exp-cert', fromTick: 0, toTick: 60, certified: true });
  const certifiedModel = kpi.readModel({ months: 2, days: 14, tick: 60 });
  const certified = projectCityDashboard({
    tick: 60,
    kpiReadModel: certifiedModel,
    kpiOwnerMounted: true,
  });
  assert.equal(certified.exposure.state, 'CERTIFIED');
  assert.equal(certified.exposure.exposureSeconds, 0.5);
  assert.equal(certified.incidents.state, 'UNAVAILABLE');
  assert.equal(certified.incidents.reason, CITY_UNAVAILABLE_REASONS.NO_INCIDENT_EVIDENCE);
  assert.equal(certified.incidents.collisions, null);
  assert.equal(certified.incidents.blockedSeconds, null);

  const kpiUncertified = createKpiStore({ clockConfig: SMALL_CLOCK });
  kpiUncertified.applySettlement({ rideId: 'exp-r2', tick: 10, state: 'COMPLETED', revenueMinorUnits: 1000 });
  kpiUncertified.recordExposure({ exposureId: 'exp-uncert', fromTick: 0, toTick: 60, certified: false });
  const uncertifiedModel = kpiUncertified.readModel({ months: 2, days: 14, tick: 60 });
  const uncertified = projectCityDashboard({ tick: 60, kpiReadModel: uncertifiedModel, kpiOwnerMounted: true });
  assert.equal(uncertified.exposure.state, 'NOT_CERTIFIED');
  assert.equal(uncertified.exposure.reason, CITY_UNAVAILABLE_REASONS.NOT_CERTIFIED);
  assert.equal(uncertified.exposure.uncertifiedCount, 1);
});

test('kpi-ui consequence feedback: null before events, first day not a decline, exact day-over-day buckets/directions, NO_EVENT and forbidden copy zero', () => {
  const empty = createKpiStore({ clockConfig: SMALL_CLOCK });
  empty.setTick(30);
  const emptyModel = empty.readModel({ months: 2, days: 14, tick: 30 });
  assert.equal(projectCityConsequenceFeedback(emptyModel, { tick: 30 }), null);
  assert.equal(buildCityConsequenceHudPlan(null), null);

  const singleDay = makeSingleDayStore();
  singleDay.setTick(50);
  const firstModel = singleDay.readModel({ months: 2, days: 14, tick: 50 });
  const first = projectCityConsequenceFeedback(firstModel, {
    tick: 50,
    controlMode: 'MANUAL',
    lastReview: { rideId: 'day0-r1', comfortPenalty: 0.5 },
  });
  assert.equal(first.state, CITY_CONSEQUENCE_STATES.NO_BASELINE);
  assert.equal(first.currentDayMatchesTick, true);
  assert.equal(first.reportedDaySource, 'TICK_DAY');
  assert.equal(first.baseline, null);
  assert.equal(first.ratingAvailability, CITY_RATING_AVAILABILITY.NO_BASELINE);
  assert.deepEqual(first.directions, {
    revenue: CITY_DIRECTIONS.UNKNOWN,
    completedRides: CITY_DIRECTIONS.UNKNOWN,
    failedRides: CITY_DIRECTIONS.UNKNOWN,
    cancelledRides: CITY_DIRECTIONS.UNKNOWN,
    serviceIncidents: CITY_DIRECTIONS.UNKNOWN,
    reviews: CITY_DIRECTIONS.UNKNOWN,
    rating: CITY_DIRECTIONS.UNKNOWN,
    lowReviews: CITY_DIRECTIONS.UNKNOWN,
  });
  assert.equal(first.current.revenueMinorUnits, 100_000);
  assert.equal(first.current.completedRides, 1);
  assert.equal(first.current.reviewCount, 1);
  assert.equal(first.current.ratingSum, 4);
  assert.equal(first.current.meanRating, 4);
  assert.equal(first.current.serviceIncidents, 0);
  assert.equal(first.current.lowReviews, 0);
  assert.deepEqual(first.xp, { debits: 0, credits: 0, negativeCredits: false });
  assert.deepEqual(first.missionPlan, { state: 'NONE', xpGranted: 0 });
  assert.equal(first.styleFidelity.controlMode, 'MANUAL');
  assert.equal(first.styleFidelity.comfortTerm, 0.5);
  assert.equal(first.historyRebuilds, 0);
  assert.equal(first.xpLossMessages, 0);
  const firstPlan = buildCityConsequenceHudPlan(first);
  assert.equal(firstPlan.state, CITY_CONSEQUENCE_STATES.NO_BASELINE);
  assert.match(firstPlan.text, /first simulated day/i);
  assert.equal(/decline/i.test(firstPlan.text), false, 'first day with data must never be presented as a decline');
  assert.equal(FORBIDDEN_COPY.test(firstPlan.text), false);
  assert.match(firstPlan.text, /Mission plan: NONE · xpGranted 0/);

  // Day 2 comparable against immediately previous day; exact copied buckets.
  const twoDays = makeTwoDayStore();
  twoDays.setTick(DAY + 40);
  const secondModel = twoDays.readModel({ months: 2, days: 14, tick: DAY + 40 });
  const second = projectCityConsequenceFeedback(secondModel, {
    tick: DAY + 40,
    controlMode: 'AUTO',
    lastReview: { rideId: 'day1-r1', comfortPenalty: 0.25 },
  });
  assert.equal(second.state, CITY_CONSEQUENCE_STATES.COMPARABLE);
  assert.equal(second.currentDayMatchesTick, true);
  assert.equal(second.ratingAvailability, CITY_RATING_AVAILABILITY.AVAILABLE);
  assert.equal(second.current.revenueMinorUnits, 120_000);
  assert.equal(second.baseline.revenueMinorUnits, 100_000);
  assert.equal(second.directions.revenue, CITY_DIRECTIONS.UP);
  assert.equal(second.directions.completedRides, CITY_DIRECTIONS.FLAT);
  assert.equal(second.directions.serviceIncidents, CITY_DIRECTIONS.FLAT);
  assert.equal(second.directions.rating, CITY_DIRECTIONS.DOWN);
  assert.equal(second.metrics.rating.currentMean, 2);
  assert.equal(second.metrics.rating.baselineMean, 4);
  assert.equal(second.current.serviceIncidents, 0);
  assert.equal(second.current.lowReviews, 1);
  assert.equal(second.baseline.lowReviews, 0);
  assert.equal(second.directions.lowReviews, CITY_DIRECTIONS.UP);
  assert.equal(second.current.ratingHistogram.length, 6);
  assert.equal(second.baseline.ratingHistogram.length, 6);
  const secondPlan = buildCityConsequenceHudPlan(second);
  assert.match(secondPlan.text, /revenue up/);
  assert.match(secondPlan.text, /comfort term 0\.25/);
  assert.equal(FORBIDDEN_COPY.test(secondPlan.text), false);

  // Current simulated day without events: NO_EVENT, last retained day reported without comparison.
  const dayOneQuiet = makeSingleDayStore();
  dayOneQuiet.setTick(DAY + 40);
  const quietModel = dayOneQuiet.readModel({ months: 2, days: 14, tick: DAY + 40 });
  const quiet = projectCityConsequenceFeedback(quietModel, { tick: DAY + 40 });
  assert.equal(quiet.state, CITY_CONSEQUENCE_STATES.NO_EVENT);
  assert.equal(quiet.currentDayMatchesTick, false);
  assert.equal(quiet.reportedDaySource, 'LAST_RETAINED_DAY');
  assert.equal(quiet.current.dayNumber, 1);
  assert.equal(quiet.baseline, null);
  assert.equal(quiet.directions.revenue, CITY_DIRECTIONS.UNKNOWN);
  const quietPlan = buildCityConsequenceHudPlan(quiet);
  assert.match(quietPlan.text, /no comparison is made/);
  assert.equal(FORBIDDEN_COPY.test(quietPlan.text), false);

  // Service incidents = failed + cancelled; low reviews = 0..2; current/baseline empty rating availability.
  const mixed = createKpiStore({ clockConfig: SMALL_CLOCK });
  mixed.applySettlement({ rideId: 'm-d0-c', tick: 10, state: 'COMPLETED', revenueMinorUnits: 10_000 });
  mixed.applyReview({ rideId: 'm-d0-c', rating: 1, tick: 10 });
  mixed.applySettlement({ rideId: 'm-d1-f', tick: DAY + 10, state: 'FAILED', revenueMinorUnits: 0 });
  mixed.applySettlement({ rideId: 'm-d1-c', tick: DAY + 20, state: 'CANCELLED', revenueMinorUnits: 0 });
  mixed.applySettlement({ rideId: 'm-d1-r', tick: DAY + 30, state: 'COMPLETED', revenueMinorUnits: 50_000 });
  mixed.setTick(DAY + 40);
  const mixedModel = mixed.readModel({ months: 2, days: 14, tick: DAY + 40 });
  const mixedProjection = projectCityConsequenceFeedback(mixedModel, { tick: DAY + 40 });
  assert.equal(mixedProjection.current.failedRides, 1);
  assert.equal(mixedProjection.current.cancelledRides, 1);
  assert.equal(mixedProjection.current.serviceIncidents, 2);
  assert.equal(mixedProjection.baseline.serviceIncidents, 0);
  assert.equal(mixedProjection.directions.serviceIncidents, CITY_DIRECTIONS.UP);
  assert.equal(mixedProjection.ratingAvailability, CITY_RATING_AVAILABILITY.CURRENT_EMPTY);
  assert.equal(mixedProjection.current.meanRating, null);
  assert.equal(mixedProjection.metrics.rating.direction, CITY_DIRECTIONS.UNKNOWN);
  assert.equal(mixedProjection.baseline.lowReviews, 1);

  // Baseline empty reviews (current has reviews, previous day has events but no reviews).
  const baselineEmpty = createKpiStore({ clockConfig: SMALL_CLOCK });
  baselineEmpty.applySettlement({ rideId: 'be-d0', tick: 10, state: 'COMPLETED', revenueMinorUnits: 5_000 });
  baselineEmpty.applySettlement({ rideId: 'be-d1', tick: DAY + 10, state: 'COMPLETED', revenueMinorUnits: 5_000 });
  baselineEmpty.applyReview({ rideId: 'be-d1', rating: 5, tick: DAY + 10 });
  baselineEmpty.setTick(DAY + 20);
  const baselineEmptyModel = baselineEmpty.readModel({ months: 2, days: 14, tick: DAY + 20 });
  const baselineEmptyProjection = projectCityConsequenceFeedback(baselineEmptyModel, { tick: DAY + 20 });
  assert.equal(baselineEmptyProjection.ratingAvailability, CITY_RATING_AVAILABILITY.BASELINE_EMPTY);
  assert.equal(baselineEmptyProjection.directions.rating, CITY_DIRECTIONS.UNKNOWN);
});

test('kpi-ui consequence HUD is one hidden-until-event role=status strip, zero listeners, <=10 Hz changed-plan writes, structural zero historyRebuilds/xpLossMessages', () => {
  const kpi = createKpiStore({ clockConfig: SMALL_CLOCK });
  let active = true;
  const service = createCityUiService({
    kpi,
    getTick: () => 0,
    getControlMode: () => 'AUTO',
    getLastReview: () => ({ rideId: 'day0-r1', comfortPenalty: 0.5 }),
  });
  const doc = createFakeDocument();
  const hud = createConsequenceHud({
    document: doc,
    parent: doc.body,
    service,
    isActive: () => active,
  });
  assert.equal(doc.globalListenerAdds, 0);
  assert.equal(hud.element.getAttribute('role'), 'status');
  assert.equal(hud.element.hidden, true);
  assert.equal(collectElements(hud.element, (node) => node !== hud.element && node.getAttribute?.('role') === 'status').length, 0);

  const beforeEvent = hud.update(0);
  assert.equal(beforeEvent.code, CITY_CONSEQUENCE_HUD_CODES.SKIPPED_UNCHANGED);
  assert.equal(beforeEvent.hidden, true);
  assert.equal(beforeEvent.historyRebuilds, 0);
  assert.equal(beforeEvent.xpLossMessages, 0);
  assert.equal(hud.planText(), null);

  // Real commercial event appears at the next allowed refresh (12 ticks).
  kpi.applySettlement({ rideId: 'day0-r1', tick: 10, state: 'COMPLETED', revenueMinorUnits: 100_000 });
  kpi.applyReview({ rideId: 'day0-r1', rating: 4, tick: 10 });
  const shown = hud.update(12);
  assert.equal(shown.code, CITY_CONSEQUENCE_HUD_CODES.UPDATED);
  assert.equal(shown.hidden, false);
  assert.equal(hud.element.hidden, false);
  assert.equal(hud.element.getAttribute('data-state'), CITY_CONSEQUENCE_STATES.NO_BASELINE);
  assert.match(hud.planText(), /first simulated day/i);
  assert.equal(FORBIDDEN_COPY.test(hud.planText()), false);
  assert.equal(shown.historyRebuilds, 0);
  assert.equal(shown.xpLossMessages, 0);

  const throttled = hud.update(18);
  assert.equal(throttled.code, CITY_CONSEQUENCE_HUD_CODES.SKIPPED_THROTTLED);
  assert.equal(throttled.reads, 0);
  const unchanged = hud.update(24);
  assert.equal(unchanged.code, CITY_CONSEQUENCE_HUD_CODES.SKIPPED_UNCHANGED);
  assert.equal(unchanged.writes, 0);
  assert.equal(unchanged.reads, 1);

  // Day 2 real event changes the plan to COMPARABLE.
  kpi.applySettlement({ rideId: 'day1-r1', tick: DAY + 10, state: 'COMPLETED', revenueMinorUnits: 200_000 });
  kpi.applyReview({ rideId: 'day1-r1', rating: 5, tick: DAY + 10 });
  const changed = hud.update(DAY + 40);
  assert.equal(changed.code, CITY_CONSEQUENCE_HUD_CODES.UPDATED);
  assert.equal(changed.writes, 1);
  assert.equal(hud.element.getAttribute('data-state'), CITY_CONSEQUENCE_STATES.COMPARABLE);
  assert.match(hud.planText(), /compared with the previous simulated day/);
  assert.equal(FORBIDDEN_COPY.test(hud.planText()), false);

  active = false;
  const readsBefore = service.stats().consequenceReads;
  const closed = hud.update(DAY + 80);
  assert.equal(closed.code, CITY_CONSEQUENCE_HUD_CODES.SKIPPED_CLOSED);
  assert.equal(closed.reads, 0);
  assert.equal(service.stats().consequenceReads, readsBefore);
  const stats = hud.stats();
  assert.equal(stats.listeners, 0);
  assert.equal(stats.historyScans, 0);
  assert.equal(stats.historyRebuilds, 0);
  assert.equal(stats.xpLossMessages, 0);
  assert.equal(stats.xpWrites, 0);
  assert.equal(stats.historyRebuilds, 0);
  assert.equal(doc.globalListenerAdds, 0);
});

test('kpi-ui City panel is an accessible single dialog with native trigger, unavailable owner reasons, closed zero reads and host Escape/focus restore', () => {
  const kpi = makeTwoDayStore();
  kpi.setTick(DAY + 40);
  const service = createCityUiService({
    kpi,
    fleetActors: {
      healthReport: () => ({
        counts: { AVAILABLE: 23, BLOCKED: 1, DAMAGED: 0, OFFLINE: 0 },
        trackedTaxis: 24,
        factIds: 1,
        journalEntries: 1,
        consistent: true,
        violations: [],
      }),
      report: () => ({}),
    },
    passengers: { frame: () => ({ phase: 'NONE', occupancy: 0, passengerVisible: false }) },
    blockFacts: [{ taxiId: 'taxi-blocked', reason: 'TRAFFIC_BLOCK' }],
    getTick: () => kpi.tick(),
    getControlMode: () => 'MANUAL',
    getLastReview: () => ({ rideId: 'day1-r1', comfortPenalty: 0.25 }),
  });
  const { doc, host, port } = makeUiHost();
  const wrapper = createCityPanel({ host, service, triggerParent: doc.body });
  const panel = wrapper.panel;
  assert.equal(doc.globalListenerAdds, 0);
  assert.equal(panel.trigger.tagName, 'BUTTON');
  assert.equal(panel.trigger.getAttribute('type'), 'button');
  assert.equal(panel.trigger.textContent, 'City');
  assert.equal(panel.trigger.getAttribute('data-panel-trigger'), 'city');

  const closed = wrapper.update(0);
  const closedRefresh = panel.refresh(0);
  assert.equal(closed.code, 'SKIPPED_CLOSED');
  assert.equal(closedRefresh.code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(closedRefresh.reads, 0);
  assert.equal(closedRefresh.renders, 0);
  assert.equal(service.stats().reads, 0);

  panel.trigger.click();
  assert.equal(panel.isOpen, true);
  assert.equal(port.paused, true);
  assert.equal(panel.dialog.getAttribute('role'), 'dialog');
  assert.equal(panel.dialog.getAttribute('aria-modal'), 'true');
  assert.equal(doc.activeElement, panel.closeButton);
  const summary = doc.getElementById('city-summary');
  assert.ok(summary);
  assert.equal(summary.getAttribute('data-history-scans'), '0');
  assert.equal(summary.getAttribute('data-history-rebuilds'), '0');
  assert.equal(summary.getAttribute('data-copy-issues'), '0');
  const dialogText = collectText(panel.dialog);
  assert.match(dialogText, /Rides: UNAVAILABLE \[NO_RIDE_LIFECYCLE_OWNER\]/);
  assert.match(dialogText, /ETA owner: UNAVAILABLE \[NO_ETA_OWNER\]/);
  assert.match(dialogText, /Fleet health: AVAILABLE/);
  assert.match(dialogText, /BLOCKED 1/);
  assert.match(dialogText, /Block facts: AVAILABLE \(1 explicit fact\(s\)\)/);
  assert.match(dialogText, /Consequence: AVAILABLE · state COMPARABLE/);
  assert.match(dialogText, /service incidents/);
  assert.match(dialogText, /low reviews 0-2/);
  assert.match(dialogText, /Style fidelity: control mode MANUAL · last review comfort term 0\.25/);
  assert.match(dialogText, /debits 0 · credits 0 · negativeCredits false/);
  assert.match(dialogText, /historyRebuilds 0 · copyIssues 0/);
  assert.equal(FORBIDDEN_COPY.test(dialogText), false);
  assert.equal(collectElements(panel.dialog, (node) => node.getAttribute?.('data-city-owner')).length >= 6, true);

  // Refresh gate <=10 Hz and no global listeners.
  assert.equal(panel.refresh(0).reads, 1);
  const readsBefore = service.stats().reads;
  assert.equal(host.update(6).code, 'SKIPPED_THROTTLED');
  assert.equal(service.stats().reads, readsBefore);
  const openRefresh = host.update(12);
  assert.ok(['REFRESHED', 'SKIPPED_UNCHANGED'].includes(openRefresh.code));
  assert.equal(openRefresh.reads, 1);
  assert.equal(service.stats().reads, readsBefore + 1);

  host.handleKey('Tab', { shiftKey: false });
  assert.equal(collectElements(panel.dialog, (node) => node === doc.activeElement).length, 1);
  host.handleKey('Escape', {});
  assert.equal(panel.isOpen, false);
  assert.equal(panel.lastCloseReason, PANEL_CLOSE_REASONS.ESCAPE);
  assert.equal(port.paused, false);
  assert.equal(panel.dialog.hidden, true);
  assert.equal(doc.activeElement, panel.trigger);
  const afterClose = panel.update(24);
  assert.equal(afterClose.code, PANEL_REFRESH_CODES.SKIPPED_CLOSED);
  assert.equal(afterClose.reads, 0);
  assert.equal(doc.globalListenerAdds, 0);
  assert.equal(wrapper.stats().historyScans, 0);
  assert.equal(wrapper.stats().historyRebuilds, 0);
  assert.equal(wrapper.stats().globalListeners, 0);
});
