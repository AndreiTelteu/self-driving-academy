#!/usr/bin/env node
/**
 * Headless browser probe for PBI 349: accessible Company finance/evolution
 * panel composed over the real in-memory company ledger and live fleet actors.
 *
 * Starts the static server, opens `/?test` in headless Chrome via the DevTools
 * protocol and verifies the real browser composition:
 *   - closed Company panel does zero reads/renders and the host mounts the
 *     native `Company` trigger next to KPIs/City with zero global listeners;
 *   - real fixed-cost + ride cost facts produce negative profit marked
 *     explicitly (never hidden), real months/categories/shares and last costed
 *     ride category quantities/rates, with fleet value UNAVAILABLE/reason and
 *     structural zero historyScans/xpWrites/economyWrites/profileWrites;
 *   - disabled offer actions (LEVEL_REQUIRED/ALREADY_OWNED/PENDING_NEXT_MONTH)
 *     explain their real state and never invent offers;
 *   - clicking an available action only arms inline confirmation; Cancel
 *     leaves the ledger/fleet unchanged; Confirm sends the real evolution
 *     purchase/upgrade port, adds a real actor/route to the live fleet
 *     registry, shows raw upgrade PENDING for the next simulated month and
 *     preserves historical cost entries;
 *   - a real refusal returns a closed code + detail, leaves ledger/fleet
 *     byte-identical after business state comparison and renders in the panel;
 *   - open refresh is throttled to <=10 Hz, the 12/24-month selector works,
 *     Tab/Shift+Tab stay trapped and Escape closes/restores focus + pause;
 *   - live frames keep advancing after closing the panel with zero console
 *     errors.
 *
 *   node tools/probe-company-panel.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-company-panel.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_PORT || 5220);
const DEBUG_PORT = Number(process.env.PROBE_DEBUG_PORT || 9352);
const BASE = `http://127.0.0.1:${PORT}`;

async function findChrome() {
  const candidates = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  const local = process.env.LOCALAPPDATA;
  if (local) {
    for (const base of ['ms-playwright', 'Google\\Chrome\\Application', 'Microsoft\\Edge\\Application']) {
      const dir = join(local, base);
      if (!existsSync(dir)) continue;
      const entries = await readdir(dir).catch(() => []);
      for (const entry of entries) {
        for (const sub of [
          join(entry, 'chrome-win64', 'chrome.exe'),
          join(entry, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
          join(entry, 'chrome.exe'),
          join(entry, 'msedge.exe'),
        ]) {
          const full = join(dir, sub);
          if (existsSync(full)) candidates.push(full);
        }
      }
    }
  }
  candidates.push(
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  );
  return candidates.find((file) => existsSync(file));
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitFor(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
    } catch {}
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function check(condition, message, failures) {
  if (!condition) failures.push(message);
}

async function main() {
  const chrome = await findChrome();
  if (!chrome) throw new Error('No Chrome/Chromium found. Set CHROME_PATH.');

  const server = spawn(process.execPath, [join(root, 'tools', 'serve.mjs')], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  server.stderr.on('data', (chunk) => process.stderr.write(chunk));
  await waitFor(`${BASE}/`);

  const profile = await mkdtemp(join(tmpdir(), 'eden-company-probe-'));
  const browser = spawn(chrome, [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--mute-audio',
    '--enable-unsafe-swiftshader',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${profile}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore'] });

  const cleanup = async (code) => {
    browser.kill();
    server.kill();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
    process.exit(code);
  };
  process.on('SIGINT', () => cleanup(130));

  let list;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      if (list.length) break;
    } catch {}
    await sleep(150);
  }
  if (!list?.length) throw new Error('Chrome DevTools did not start');
  const page = list.find((target) => target.type === 'page');
  if (!page) throw new Error('No page target');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let nextId = 0;
  const pending = new Map();
  const errors = [];
  const warnings = [];
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
    if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text);
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      errors.push(message.params.args.map((arg) => arg.value ?? arg.description).join(' '));
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'warning') {
      warnings.push(message.params.args.map((arg) => arg.value ?? arg.description).join(' '));
    }
  });
  await new Promise((resolveOpen, rejectOpen) => {
    ws.addEventListener('open', resolveOpen, { once: true });
    ws.addEventListener('error', rejectOpen, { once: true });
  });
  const send = (method, params = {}) => new Promise((resolveSend) => {
    const id = ++nextId;
    pending.set(id, resolveSend);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.result?.exceptionDetails) {
      throw new Error(result.result.exceptionDetails.exception?.description || result.result.exceptionDetails.text);
    }
    return result.result?.result?.value;
  };
  const key = async (type, code, keyValue, virtualKey, modifiers = 0) => {
    await send('Input.dispatchKeyEvent', {
      type,
      code,
      key: keyValue,
      windowsVirtualKeyCode: virtualKey,
      nativeVirtualKeyCode: virtualKey,
      modifiers,
    });
  };
  const pressKey = async (code, keyValue, virtualKey, modifiers = 0) => {
    await key('keyDown', code, keyValue, virtualKey, modifiers);
    await key('keyUp', code, keyValue, virtualKey, modifiers);
    await sleep(60);
  };
  const waitForSim = async (timeoutMs = 120000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (errors.length) return null;
      const ready = await evaluate(`(() => {
        if (!window.sim || !window.sim.company || !window.sim.companyPanel || !window.sim.companyUi) return null;
        if (!window.sim.company.finance || !window.sim.company.evolution) return null;
        const data = window.sim.data();
        if (!(data.frames > 2) || !document.getElementById('loading').hidden) return null;
        return { frames: data.frames, tick: data.tick, paused: window.sim.params.paused };
      })()`).catch(() => null);
      if (ready) return ready;
      await sleep(200);
    }
    return null;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: `${BASE}/?test` });

  const ready = await waitForSim();
  if (!ready) {
    for (const error of errors.slice(0, 5)) console.error('console:', error);
    throw new Error('Game did not reach a ready first frame with the Company panel');
  }

  const failures = [];
  // Unlock the existing audio host before counting global listeners.
  await evaluate(`(() => {
    for (let i = 0; i < 2; i++) {
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyH', key: 'h' }));
      window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyH', key: 'h' }));
    }
  })()`);

  const initial = await evaluate(`(() => {
    window.__probe = {
      globalAdds: { window: 0, document: 0 },
      origWindowAdd: window.addEventListener.bind(window),
      origDocumentAdd: document.addEventListener.bind(document),
    };
    window.addEventListener = function(...args) { window.__probe.globalAdds.window++; return window.__probe.origWindowAdd(...args); };
    document.addEventListener = function(...args) { window.__probe.globalAdds.document++; return window.__probe.origDocumentAdd(...args); };
    const wrapper = window.sim.companyPanel;
    const panel = wrapper.panel;
    const closedRefresh = panel.refresh(0);
    const closedUpdate = panel.update(0);
    const wrapperClosed = wrapper.refresh(0);
    const wrapperUpdate = wrapper.update(0);
    const closedWindow = wrapper.setWindowMonths(24);
    const triggers = [...document.querySelectorAll('#panel-triggers button')].map((button) => ({
      id: button.id,
      label: button.textContent,
      type: button.getAttribute('type'),
      trigger: button.getAttribute('data-panel-trigger'),
    }));
    return {
      closedCodes: [closedRefresh.code, closedUpdate.code, wrapperClosed.code, wrapperUpdate.code, closedWindow.code],
      closedReads: closedRefresh.reads + closedUpdate.reads + wrapperClosed.reads + wrapperUpdate.reads,
      closedRenders: closedRefresh.renders + closedUpdate.renders + wrapperClosed.renders,
      serviceReads: window.sim.companyUi.stats().reads,
      windowMonths: wrapper.windowMonths,
      triggers,
      handles: {
        panel: Boolean(window.sim.company.panel),
        service: Boolean(window.sim.company.service),
        finance: Boolean(window.sim.company.finance),
        evolution: Boolean(window.sim.company.evolution),
        fleetActors: Boolean(window.sim.fleetActors),
      },
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(initial.closedCodes.every((code) => code === 'SKIPPED_CLOSED'),
    `closed Company panel refresh/update must return SKIPPED_CLOSED: ${initial.closedCodes.join(',')}`, failures);
  check(initial.closedReads === 0 && initial.closedRenders === 0 && initial.serviceReads === 0,
    'closed Company panel must do zero reads/renders', failures);
  check(initial.windowMonths === 12, 'closed setWindowMonths must not mutate window state', failures);
  check(initial.handles.panel && initial.handles.service && initial.handles.finance
    && initial.handles.evolution && initial.handles.fleetActors,
  'sim.company handles (panel/service/finance/evolution/fleetActors) must be exposed', failures);
  check(initial.triggers.some((trigger) => trigger.id === 'company-trigger'
    && trigger.label === 'Company' && trigger.type === 'button' && trigger.trigger === 'company'),
  'native Company trigger must be mounted with type=button', failures);
  check(initial.triggers.some((trigger) => trigger.id === 'kpi-trigger' && trigger.label === 'KPIs')
    && initial.triggers.some((trigger) => trigger.id === 'city-trigger' && trigger.label === 'City'),
  'existing KPIs and City triggers must stay mounted', failures);
  check(initial.globalAdds.window === 0 && initial.globalAdds.document === 0,
    'initialising Company panel must add zero global listeners', failures);

  // Seed real company facts while paused: fixed costs + one completed ride with
  // planned distance and low revenue -> real negative profit and category lines.
  const seeded = await evaluate(`(() => {
    window.sim.pause(true);
    const tick = window.sim.data().tick;
    const evolution = window.sim.company.evolution;
    const finance = window.sim.company.finance;
    const fixed = evolution.applyFixedCosts({ tick });
    const ride = evolution.recordRideCost({
      rideId: 'probe-company-ride-1',
      tick,
      terminalState: 'COMPLETED',
      terminalReason: null,
      passengerAboard: true,
      revenueMinorUnits: 100_000,
      plannedDistanceM: 2500,
      incidentCount: 0,
      settlementId: 'ride-settlement:probe-company-ride-1',
      pricingVersion: 'tariffs-sda-v1',
    });
    const totals = finance.totals();
    return {
      tick,
      fixedStatus: fixed.status,
      rideStatus: ride.status,
      totals: {
        revenueMinorUnits: totals.revenueMinorUnits,
        netCostMinorUnits: totals.netCostMinorUnits,
        profitMinorUnits: totals.profitMinorUnits,
        profitIsNegative: totals.profitIsNegative,
        cashMinorUnits: totals.cashMinorUnits,
        investmentWrites: totals.investmentWrites,
        historyScans: totals.historyScans,
        xpWrites: totals.xpWrites,
        economyWrites: totals.economyWrites,
      },
      fleetCounts: window.sim.fleetActors.counts(),
    };
  })()`);
  check(seeded.fixedStatus === 'APPLIED' && seeded.rideStatus === 'RECORDED'
    && seeded.totals.profitMinorUnits < 0 && seeded.totals.profitIsNegative === true
    && seeded.totals.investmentWrites === 0 && seeded.totals.historyScans === 0
    && seeded.totals.xpWrites === 0 && seeded.totals.economyWrites === 0,
  `real company facts must produce negative operating profit with zero side effects: ${JSON.stringify(seeded)}`, failures);

  // Open through the native Company button immediately after unpausing, then verify render.
  const opened = await evaluate(`(() => {
    window.sim.pause(false);
    document.getElementById('company-trigger').click();
    const panel = window.sim.companyPanel.panel;
    const dialog = panel.dialog;
    const labelled = document.getElementById(dialog.getAttribute('aria-labelledby'));
    const described = document.getElementById(dialog.getAttribute('aria-describedby'));
    const summary = document.getElementById('company-summary');
    const rows = [...document.querySelectorAll('#company-table-months tbody tr')];
    const points = [...document.querySelectorAll('#company-chart-months [data-company-point]')];
    const costRows = [...document.querySelectorAll('#company-table-costs [data-cost-category]')];
    const lastRide = document.getElementById('company-last-ride');
    const rideLines = [...document.querySelectorAll('#company-last-ride-lines [data-last-ride-category]')];
    const offerRows = [...document.querySelectorAll('#company-offers-list [data-offer-id]')];
    const upgradeRows = [...document.querySelectorAll('#company-upgrades-list [data-upgrade-id]')];
    const disabledReasons = [...document.querySelectorAll('#company-section-investments [data-disabled-reason]')].map((node) => node.getAttribute('data-disabled-reason'));
    const confirmGroups = [...document.querySelectorAll('#company-section-investments [data-offer-confirm], #company-section-investments [data-upgrade-confirm]')];
    const text = dialog.textContent;
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      role: dialog.getAttribute('role'),
      modal: dialog.getAttribute('aria-modal'),
      labelled: Boolean(labelled && labelled.textContent === 'Company'),
      described: Boolean(described && described.textContent.length > 20),
      focusedClose: document.activeElement ? document.activeElement.getAttribute('data-panel-close') : null,
      nestedDialogs: [...dialog.querySelectorAll('[role="dialog"]')].length,
      structural: {
        historyScans: summary.getAttribute('data-history-scans'),
        xpWrites: summary.getAttribute('data-xp-writes'),
        economyWrites: summary.getAttribute('data-economy-writes'),
        profileWrites: summary.getAttribute('data-profile-writes'),
        tariffWrites: summary.getAttribute('data-tariff-writes'),
        styleWrites: summary.getAttribute('data-style-writes'),
        profitNegative: summary.getAttribute('data-profit-negative'),
        profitMinor: summary.getAttribute('data-profit-minor'),
        fleetState: summary.getAttribute('data-fleet-value-state'),
        fleetReason: summary.getAttribute('data-fleet-value-reason'),
        level: summary.getAttribute('data-company-level'),
        offerCatalog: summary.getAttribute('data-offer-catalog-version'),
        upgradeCatalog: summary.getAttribute('data-upgrade-catalog-version'),
      },
      indicators: {
        revenue: document.getElementById('company-indicator-revenue').textContent,
        netCosts: document.getElementById('company-indicator-net-costs').textContent,
        profit: document.getElementById('company-indicator-profit').textContent,
        cash: document.getElementById('company-indicator-cash').textContent,
        fleet: document.getElementById('company-indicator-fleet-value').textContent,
        level: document.getElementById('company-indicator-level').textContent,
      },
      monthRows: rows.map((row) => ({
        key: row.getAttribute('data-row-key'),
        state: row.getAttribute('data-state'),
        negative: row.getAttribute('data-negative'),
        text: row.textContent,
      })),
      chartPoints: points.map((point) => ({
        key: point.getAttribute('data-company-point'),
        state: point.getAttribute('data-state'),
        label: point.getAttribute('aria-label'),
        title: point.getAttribute('title'),
        tabindex: point.getAttribute('tabindex'),
      })),
      costRows: costRows.map((row) => ({
        category: row.getAttribute('data-cost-category'),
        lastMonth: row.getAttribute('data-last-month-minor'),
        windowTotal: row.getAttribute('data-window-total-minor'),
        shareNumerator: row.getAttribute('data-share-numerator'),
        shareDenominator: row.getAttribute('data-share-denominator'),
        text: row.textContent,
      })),
      lastRide: {
        state: lastRide.getAttribute('data-state'),
        rideId: lastRide.getAttribute('data-ride-id'),
        text: lastRide.textContent,
        lines: rideLines.map((line) => ({
          category: line.getAttribute('data-last-ride-category'),
          state: line.getAttribute('data-state'),
          quantity: line.getAttribute('data-quantity'),
          unit: line.getAttribute('data-unit'),
          amount: line.getAttribute('data-amount-minor'),
          text: line.textContent,
        })),
      },
      offers: offerRows.map((row) => ({
        id: row.getAttribute('data-offer-id'),
        state: row.getAttribute('data-state'),
        enabled: row.getAttribute('data-action-enabled'),
      })),
      upgrades: upgradeRows.map((row) => ({
        id: row.getAttribute('data-upgrade-id'),
        state: row.getAttribute('data-state'),
        enabled: row.getAttribute('data-action-enabled'),
      })),
      disabledReasons,
      confirmGroupsHidden: confirmGroups.every((group) => group.hidden === true),
      actionResultPresent: document.getElementById('company-action-result').getAttribute('data-action-present'),
      text,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(Boolean(opened && opened.open && opened.paused), 'Company button must open the modal panel and pause via host', failures);
  check(opened.role === 'dialog' && opened.modal === 'true' && opened.labelled && opened.described
    && opened.nestedDialogs === 0 && opened.focusedClose === 'company',
  'Company dialog needs role=dialog, aria-modal, labelled/described and focus on Close', failures);
  check(opened.structural.historyScans === '0' && opened.structural.xpWrites === '0'
    && opened.structural.economyWrites === '0' && opened.structural.profileWrites === '0'
    && opened.structural.tariffWrites === '0' && opened.structural.styleWrites === '0',
  'Company panel must report structural zero history/xp/economy/profile/tariff/style writes', failures);
  check(opened.structural.profitNegative === 'true' && Number(opened.structural.profitMinor) < 0
    && /Profit: -\S+ SDA \(NEGATIVE\)/.test(opened.indicators.profit)
    && /NEGATIVE/.test(opened.indicators.profit),
  'negative profit must be explicitly marked and never hidden/clamped', failures);
  check(opened.indicators.revenue.includes('Revenue: 1000 SDA')
    && opened.indicators.netCosts.includes('Net operating costs:')
    && opened.indicators.cash.includes('Cash:')
    && opened.structural.fleetState === 'UNAVAILABLE'
    && opened.structural.fleetReason === 'INITIAL_FLEET_ACQUISITION_BASIS_OPEN'
    && opened.indicators.fleet.includes('UNAVAILABLE [INITIAL_FLEET_ACQUISITION_BASIS_OPEN]')
    && opened.indicators.level.includes('Company level: 1'),
  'indicators must show real revenue/costs/cash, UNAVAILABLE fleet value with reason and level', failures);
  check(opened.monthRows.length === 1 && opened.monthRows[0].state === 'AVAILABLE'
    && opened.monthRows[0].negative === 'true' && /NEGATIVE/.test(opened.monthRows[0].text)
    && opened.chartPoints.length === opened.monthRows.length
    && opened.chartPoints[0].key === opened.monthRows[0].key
    && opened.chartPoints[0].tabindex === '0' && Boolean(opened.chartPoints[0].label),
  'Company month chart and table must share the same real chronological list with accessible points', failures);
  check(opened.costRows.length === 7
    && opened.costRows.every((row) => row.windowTotal !== '' && row.shareDenominator !== '' && row.shareNumerator !== '')
    && opened.costRows.find((row) => row.category === 'INSURANCE').windowTotal === '120000'
    && opened.costRows.find((row) => row.category === 'SALARIES').windowTotal === '240000'
    && opened.costRows.find((row) => row.category === 'LICENSES').windowTotal === '40000'
    && opened.costRows.find((row) => row.category === 'SERVICE').lastMonth === '4000',
  'costs table must show all seven categories with exact last-month/window/share values', failures);
  check(opened.lastRide.state === 'AVAILABLE' && opened.lastRide.rideId === 'probe-company-ride-1'
    && opened.lastRide.lines.length === 7
    && opened.lastRide.lines.filter((line) => line.state === 'AVAILABLE').length === 4
    && opened.lastRide.lines.filter((line) => line.state === 'NOT_ON_RIDE').length === 3
    && opened.lastRide.lines.find((line) => line.category === 'ENERGY').quantity === '2.5'
    && opened.lastRide.lines.find((line) => line.category === 'ENERGY').unit === 'km'
    && opened.lastRide.lines.find((line) => line.category === 'ENERGY').amount === '15000'
    && opened.lastRide.lines.find((line) => line.category === 'SERVICE').amount === '4000',
  `last costed ride must detail each category and quantity: ${JSON.stringify(opened.lastRide)}`, failures);
  check(opened.offers.length === 6 && opened.upgrades.length === 5
    && opened.structural.offerCatalog === 'company-vehicle-offers-v1'
    && opened.structural.upgradeCatalog === 'company-cost-upgrades-v1'
    && opened.offers.find((row) => row.id === 'offer-compact-city').enabled === 'true'
    && opened.offers.find((row) => row.id === 'offer-compact-pro').state === 'LEVEL_REQUIRED'
    && opened.disabledReasons.includes('LEVEL_REQUIRED')
    && opened.confirmGroupsHidden === true && opened.actionResultPresent === 'false',
  'catalog rows must show all real offers/upgrades with disabled reasons and hidden confirmations', failures);
  check(opened.text.includes('company-vehicle-offers-v1') && opened.text.includes('company-cost-upgrades-v1')
    && opened.text.includes('Disabled action: LEVEL_REQUIRED')
    && opened.globalAdds.window === 0 && opened.globalAdds.document === 0,
  'Company dialog copy/catalog versions and zero global listener additions required', failures);

  // Explicit confirmation: arm, cancel (nothing sent), then confirm a real purchase.
  const offerFlow = await evaluate(`(() => {
    const panel = window.sim.companyPanel.panel;
    const service = window.sim.companyUi;
    const finance = window.sim.company.finance;
    const evolution = window.sim.company.evolution;
    const fleetActors = window.sim.fleetActors;
    const el = (id) => document.getElementById(id);
    const action = el('company-offer-action-offer-compact-city');
    const group = el('company-offer-confirm-offer-compact-city');
    const confirm = el('company-offer-confirm-button-offer-compact-city');
    const cancel = el('company-offer-cancel-button-offer-compact-city');
    const row = el('company-offer-row-offer-compact-city');
    const before = {
      totals: JSON.stringify(finance.totals()),
      investments: finance.investments().length,
      purchases: evolution.purchases().length,
      counts: JSON.stringify(fleetActors.counts()),
      intents: service.stats().intents,
    };
    // Disabled action does nothing and explains its reason.
    const disabledAction = el('company-offer-action-offer-compact-pro');
    const disabledClick = disabledAction.click();
    const disabledBlocked = disabledAction.disabled === true
      && (disabledClick === null || disabledClick === undefined)
      && disabledAction.getAttribute('data-disabled-reason') === 'LEVEL_REQUIRED';
    action.click();
    const armed = {
      groupHidden: group.hidden,
      actionHidden: action.hidden,
      rowArmed: row.getAttribute('data-confirm-armed'),
      focusConfirm: document.activeElement === confirm,
      status: panel.status.textContent,
      intents: service.stats().intents,
      unchanged: JSON.stringify(finance.totals()) === before.totals
        && finance.investments().length === before.investments
        && evolution.purchases().length === before.purchases
        && JSON.stringify(fleetActors.counts()) === before.counts,
    };
    cancel.click();
    const cancelled = {
      groupHidden: group.hidden,
      actionHidden: action.hidden,
      rowArmed: row.getAttribute('data-confirm-armed'),
      focusAction: document.activeElement === action,
      status: panel.status.textContent,
      intents: service.stats().intents,
      unchanged: JSON.stringify(finance.totals()) === before.totals
        && finance.investments().length === before.investments
        && evolution.purchases().length === before.purchases
        && JSON.stringify(fleetActors.counts()) === before.counts,
    };
    action.click();
    confirm.click();
    const afterPurchase = evolution.purchases()[0] ?? null;
    const registryVehicle = afterPurchase ? fleetActors.registry.get(afterPurchase.vehicleId) : null;
    const actor = afterPurchase ? fleetActors.get(afterPurchase.vehicleId) : null;
    const totals = finance.totals();
    const resultBox = el('company-action-result');
    const newRow = el('company-offer-row-offer-compact-city');
    const newAction = el('company-offer-action-offer-compact-city');
    const reasonNode = el('company-offer-reason-offer-compact-city');
    return {
      disabledBlocked,
      armed,
      cancelled,
      afterPurchase: {
        resultOk: resultBox.getAttribute('data-action-ok'),
        resultCode: resultBox.getAttribute('data-action-code'),
        resultText: resultBox.textContent,
        status: panel.status.textContent,
        rowState: newRow.getAttribute('data-state'),
        actionDisabled: newAction.disabled,
        actionReason: newAction.getAttribute('data-disabled-reason'),
        reasonText: reasonNode ? reasonNode.textContent : null,
        focusInsideDialog: panel.dialog.contains(document.activeElement),
        intents: service.stats().intents,
        refusals: service.stats().refusals,
        investmentWrites: totals.investmentWrites,
        investmentsMinorUnits: totals.investmentsMinorUnits,
        purchases: evolution.purchases().length,
        offerId: afterPurchase ? afterPurchase.offerId : null,
        vehicleId: afterPurchase ? afterPurchase.vehicleId : null,
        slot: afterPurchase ? afterPurchase.slot : null,
        classId: afterPurchase ? afterPurchase.classId : null,
        registryVehicleExists: Boolean(registryVehicle && registryVehicle.driverKind === 'TAXI' && registryVehicle.classId === 'compact'),
        registrySlotMatches: Boolean(registryVehicle && afterPurchase && registryVehicle.slot === afterPurchase.slot),
        actorExists: Boolean(actor),
        actorRoutePathLength: actor && actor.route ? actor.route.path.length : 0,
        actorLaneId: actor ? actor.laneId : null,
        actorRouteStartsWithLaneId: Boolean(actor && actor.route && actor.route.path[0] === actor.laneId),
        fleetCounts: fleetActors.counts(),
        fleetValueState: el('company-summary').getAttribute('data-fleet-value-state'),
        fleetValueReason: el('company-summary').getAttribute('data-fleet-value-reason'),
        fleetIndicator: el('company-indicator-fleet-value').textContent,
      },
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(offerFlow.disabledBlocked, 'disabled offer action must be disabled and explain its real reason', failures);
  check(offerFlow.armed.groupHidden === false && offerFlow.armed.actionHidden === true
    && offerFlow.armed.rowArmed === 'true' && offerFlow.armed.focusConfirm === true
    && /Confirmation required/.test(offerFlow.armed.status) && offerFlow.armed.intents === 0
    && offerFlow.armed.unchanged,
  'clicking an available action must only arm explicit confirmation and send nothing', failures);
  check(offerFlow.cancelled.groupHidden === true && offerFlow.cancelled.actionHidden === false
    && offerFlow.cancelled.rowArmed === 'false' && offerFlow.cancelled.focusAction === true
    && /Cancelled/.test(offerFlow.cancelled.status) && offerFlow.cancelled.intents === 0
    && offerFlow.cancelled.unchanged,
  'Cancel must disarm confirmation, restore focus and leave ledger/fleet unchanged', failures);
  const purchased = offerFlow.afterPurchase;
  check(purchased.resultOk === 'true' && purchased.resultCode === 'PURCHASED'
    && /Accepted PURCHASED: Purchased offer-compact-city/.test(purchased.resultText)
    && /PURCHASED/.test(purchased.status) && purchased.rowState === 'OWNED'
    && purchased.actionDisabled === true && purchased.actionReason === 'ALREADY_OWNED'
    && /ALREADY_OWNED/.test(purchased.reasonText ?? '') && purchased.focusInsideDialog === true,
  `confirmed purchase must show PURCHASED and disable the owned row: ${JSON.stringify(purchased)}`, failures);
  check(purchased.intents === 1 && purchased.refusals === 0
    && purchased.investmentWrites === 1 && purchased.investmentsMinorUnits === 500_000
    && purchased.purchases === 1 && purchased.offerId === 'offer-compact-city'
    && purchased.vehicleId && purchased.classId === 'compact',
  'confirmed purchase must spend cash through the real finance/evolution port', failures);
  check(purchased.registryVehicleExists && purchased.registrySlotMatches
    && purchased.actorExists && purchased.actorRoutePathLength > 1 && purchased.actorRouteStartsWithLaneId,
  'accepted purchase must add a real taxi, preserved slot and actor with a real lane route to the live fleet', failures);
  check(purchased.fleetCounts.taxis === seeded.fleetCounts.taxis + 1
    && purchased.fleetValueState === 'UNAVAILABLE'
    && purchased.fleetValueReason === 'INITIAL_FLEET_ACQUISITION_BASIS_OPEN'
    && /owned purchases 5000 SDA/.test(purchased.fleetIndicator),
  'fleet value total must stay UNAVAILABLE with separate owned acquisition value while live taxi count increments', failures);

  // Confirm a real upgrade: pending next month visible, historical ride cost untouched.
  const upgradeFlow = await evaluate(`(() => {
    const panel = window.sim.companyPanel.panel;
    const service = window.sim.companyUi;
    const finance = window.sim.company.finance;
    const evolution = window.sim.company.evolution;
    const el = (id) => document.getElementById(id);
    const entryBefore = JSON.stringify(finance.getEntry('probe-company-ride-1'));
    const entryRead = finance.entryReadModel('probe-company-ride-1');
    const entryBusinessBefore = JSON.stringify({
      entry: entryRead.entry,
      revenueMinorUnits: entryRead.revenueMinorUnits,
      grossCostMinorUnits: entryRead.grossCostMinorUnits,
      adjustmentMinorUnits: entryRead.adjustmentMinorUnits,
      netCostMinorUnits: entryRead.netCostMinorUnits,
      profitMinorUnits: entryRead.profitMinorUnits,
    });
    const tick = window.sim.data().tick;
    const monthBefore = finance.getMonth(tick);
    const monthBusinessBefore = JSON.stringify({
      revenue: monthBefore.revenueMinorUnits,
      energy: monthBefore.energyCostMinorUnits,
      maintenance: monthBefore.maintenanceCostMinorUnits,
      incident: monthBefore.incidentCostMinorUnits,
      service: monthBefore.serviceCostMinorUnits,
      gross: monthBefore.grossCostMinorUnits,
      net: monthBefore.netCostMinorUnits,
      profit: monthBefore.profitMinorUnits,
    });
    const totalsBefore = finance.totals();
    const action = el('company-upgrade-action-upgrade-energy-efficiency');
    const confirm = el('company-upgrade-confirm-button-upgrade-energy-efficiency');
    action.click();
    const armed = !el('company-upgrade-confirm-upgrade-energy-efficiency').hidden
      && el('company-upgrade-action-upgrade-energy-efficiency').hidden
      && service.stats().intents === 1;
    confirm.click();
    const totalsAfter = finance.totals();
    const entryReadAfter = finance.entryReadModel('probe-company-ride-1');
    const entryBusinessAfter = JSON.stringify({
      entry: entryReadAfter.entry,
      revenueMinorUnits: entryReadAfter.revenueMinorUnits,
      grossCostMinorUnits: entryReadAfter.grossCostMinorUnits,
      adjustmentMinorUnits: entryReadAfter.adjustmentMinorUnits,
      netCostMinorUnits: entryReadAfter.netCostMinorUnits,
      profitMinorUnits: entryReadAfter.profitMinorUnits,
    });
    const monthAfter = finance.getMonth(tick);
    const monthBusinessAfter = JSON.stringify({
      revenue: monthAfter.revenueMinorUnits,
      energy: monthAfter.energyCostMinorUnits,
      maintenance: monthAfter.maintenanceCostMinorUnits,
      incident: monthAfter.incidentCostMinorUnits,
      service: monthAfter.serviceCostMinorUnits,
      gross: monthAfter.grossCostMinorUnits,
      net: monthAfter.netCostMinorUnits,
      profit: monthAfter.profitMinorUnits,
    });
    const pendingModifiers = evolution.pendingCostModifiers(tick);
    const row = el('company-upgrade-row-upgrade-energy-efficiency');
    const resultBox = el('company-action-result');
    return {
      armed,
      resultOk: resultBox.getAttribute('data-action-ok'),
      resultCode: resultBox.getAttribute('data-action-code'),
      resultText: resultBox.textContent,
      status: panel.status.textContent,
      rowState: row.getAttribute('data-state'),
      rowPending: row.getAttribute('data-pending'),
      rowText: row.textContent,
      actionDisabled: el('company-upgrade-action-upgrade-energy-efficiency').disabled,
      actionReason: el('company-upgrade-action-upgrade-energy-efficiency').getAttribute('data-disabled-reason'),
      pendingCount: el('company-pending-modifiers').getAttribute('data-pending-count'),
      pendingText: el('company-pending-modifiers').textContent,
      pendingModifierEntry: pendingModifiers[0] ? {
        upgradeId: pendingModifiers[0].upgradeId,
        status: pendingModifiers[0].status,
        pending: pendingModifiers[0].pending,
        effectiveFromTick: pendingModifiers[0].effectiveFromTick,
        effectiveFromMonthPeriodId: pendingModifiers[0].effectiveFromMonthPeriodId,
        effectiveBasisPoints: pendingModifiers[0].effectiveBasisPoints,
        declaredEffectBasisPoints: pendingModifiers[0].declaredEffectBasisPoints,
        effectCapBasisPoints: pendingModifiers[0].effectCapBasisPoints,
      } : null,
      activeCostScheduleVersion: finance.activeCostScheduleVersion(),
      investmentWrites: totalsAfter.investmentWrites,
      investmentsMinorUnits: totalsAfter.investmentsMinorUnits,
      profitUnchangedByInvestment: totalsAfter.profitMinorUnits === totalsBefore.profitMinorUnits,
      cashReducedByCost: totalsAfter.cashMinorUnits === totalsBefore.cashMinorUnits - 800_000,
      historyEntryUnchanged: JSON.stringify(finance.getEntry('probe-company-ride-1')) === entryBefore,
      historyEntryBusinessUnchanged: entryBusinessAfter === entryBusinessBefore,
      historyMonthBusinessUnchanged: monthBusinessAfter === monthBusinessBefore,
      intents: service.stats().intents,
      refusals: service.stats().refusals,
      focusInsideDialog: panel.dialog.contains(document.activeElement),
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(upgradeFlow.armed && upgradeFlow.resultOk === 'true' && upgradeFlow.resultCode === 'UPGRADED'
    && /Accepted UPGRADED: Upgraded upgrade-energy-efficiency/.test(upgradeFlow.resultText)
    && /UPGRADED/.test(upgradeFlow.status),
  `confirmed upgrade must show real UPGRADED result: ${JSON.stringify({ resultCode: upgradeFlow.resultCode, resultText: upgradeFlow.resultText })}`, failures);
  check(upgradeFlow.rowState === 'PENDING' && upgradeFlow.rowPending === 'true'
    && upgradeFlow.actionDisabled === true && upgradeFlow.actionReason === 'PENDING_NEXT_MONTH'
    && /pending until the next simulated month/.test(upgradeFlow.rowText)
    && upgradeFlow.pendingCount === '1'
    && upgradeFlow.pendingModifierEntry
    && upgradeFlow.pendingModifierEntry.upgradeId === 'upgrade-energy-efficiency'
    && upgradeFlow.pendingModifierEntry.status === 'PENDING'
    && upgradeFlow.pendingModifierEntry.pending === true
    && upgradeFlow.pendingModifierEntry.effectiveFromTick > seeded.tick
    && upgradeFlow.pendingModifierEntry.effectiveBasisPoints === 5_000,
  `upgrade must show PENDING next-month modifier state: ${JSON.stringify(upgradeFlow.pendingModifierEntry)}`, failures);
  check(upgradeFlow.activeCostScheduleVersion === 'costs-sda-v1'
    && upgradeFlow.investmentWrites === 2 && upgradeFlow.investmentsMinorUnits === 1_300_000
    && upgradeFlow.profitUnchangedByInvestment === true && upgradeFlow.cashReducedByCost === true,
  'pending upgrade spends cash as a separate investment without reducing operating profit or activating early', failures);
  check(upgradeFlow.historyEntryUnchanged && upgradeFlow.historyEntryBusinessUnchanged
    && upgradeFlow.historyMonthBusinessUnchanged,
  'pending upgrade must not rewrite historical cost entries or historical operating month amounts', failures);
  check(upgradeFlow.intents === 2 && upgradeFlow.refusals === 0 && upgradeFlow.focusInsideDialog === true,
  'upgrade confirm must send exactly one real intent and keep focus in the dialog', failures);

  // Real refusal with closed code + detail and unchanged business state, rendered in the panel.
  const refusal = await evaluate(`(() => {
    const panel = window.sim.companyPanel.panel;
    const service = window.sim.companyUi;
    const finance = window.sim.company.finance;
    const evolution = window.sim.company.evolution;
    const fleetActors = window.sim.fleetActors;
    const fingerprint = () => JSON.stringify({
      totals: finance.totals(),
      investments: finance.investments(),
      purchases: evolution.purchases(),
      upgrades: evolution.upgrades(),
      journal: evolution.investmentJournal(),
      counts: fleetActors.counts(),
      registryCounts: fleetActors.registry.counts(),
    });
    const before = fingerprint();
    const intentsBefore = service.stats().intents;
    const result = panel.sendIntent('purchaseOffer', { offerId: 'offer-compact-pro' });
    const after = fingerprint();
    const lastOutcome = panel.stats().lastOutcome;
    const lastTick = lastOutcome && Number.isInteger(lastOutcome.tick) ? lastOutcome.tick : 0;
    const refreshOutcome = panel.refresh(lastTick + 12);
    const resultBox = document.getElementById('company-action-result');
    const disabledRow = document.getElementById('company-offer-row-offer-compact-pro');
    return {
      ok: result.ok,
      code: result.code,
      status: result.status,
      reason: result.reason,
      detail: result.detail,
      unchanged: result.unchanged,
      domainUnchanged: before === after,
      intentsDelta: service.stats().intents - intentsBefore,
      refusals: service.stats().refusals,
      refreshCode: refreshOutcome.code,
      resultOk: resultBox.getAttribute('data-action-ok'),
      resultCode: resultBox.getAttribute('data-action-code'),
      resultStatus: resultBox.getAttribute('data-action-status'),
      resultDetail: resultBox.getAttribute('data-action-detail'),
      resultText: resultBox.textContent,
      statusText: panel.status.textContent,
      disabledState: disabledRow.getAttribute('data-state'),
      disabledReason: document.getElementById('company-offer-action-offer-compact-pro').getAttribute('data-disabled-reason'),
      disabledText: document.getElementById('company-offer-reason-offer-compact-pro').textContent,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(refusal.ok === false && refusal.code === 'LEVEL_REQUIRED' && refusal.status === 'REFUSED'
    && refusal.reason === 'LEVEL_REQUIRED'
    && refusal.detail === 'requires level 4, current level 1'
    && refusal.unchanged === true && refusal.domainUnchanged === true && refusal.intentsDelta === 1,
  `real refusal must return closed code/detail and leave ledger/fleet business state unchanged: ${JSON.stringify(refusal)}`, failures);
  check(refusal.resultOk === 'false' && refusal.resultCode === 'LEVEL_REQUIRED'
    && refusal.resultStatus === 'REFUSED' && refusal.resultDetail === 'requires level 4, current level 1'
    && /Refused LEVEL_REQUIRED: requires level 4, current level 1 \(ledger and fleet unchanged\)/.test(refusal.resultText)
    && /LEVEL_REQUIRED/.test(refusal.statusText) && /requires level 4, current level 1/.test(refusal.statusText)
    && refusal.disabledState === 'LEVEL_REQUIRED' && refusal.disabledReason === 'LEVEL_REQUIRED'
    && /Disabled action: LEVEL_REQUIRED — requires company level 4, current level 1/.test(refusal.disabledText),
  'panel must render the real refusal code/detail and disabled reason', failures);

  // Open refresh gate <=10 Hz and 12/24 selector through the host port.
  const throttle = await evaluate(`(() => {
    const panel = window.sim.companyPanel.panel;
    const wrapper = window.sim.companyPanel;
    const service = window.sim.companyUi;
    const T = Math.max(window.sim.data().tick, 50000);
    const baseline = panel.refresh(T);
    const readsBefore = service.stats().reads;
    const throttled = panel.refresh(T + 6);
    const readsMid = service.stats().reads;
    const allowed = panel.refresh(T + 18);
    const readsAfter = service.stats().reads;
    const select = document.getElementById('company-window-select');
    const beforeSelectReads = service.stats().reads;
    select.value = '24';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      baselineCode: baseline.code,
      baselineReads: baseline.reads,
      throttledCode: throttled.code,
      throttledReads: throttled.reads,
      readsDeltaThrottled: readsMid - readsBefore,
      allowedCode: allowed.code,
      allowedReads: allowed.reads,
      readsDeltaAllowed: readsAfter - readsMid,
      windowMonths: wrapper.windowMonths,
      summaryWindow: document.getElementById('company-months-summary').getAttribute('data-window-months'),
      maxMonths: document.getElementById('company-months-summary').getAttribute('data-max-months'),
      selectReadsDelta: service.stats().reads - beforeSelectReads,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(throttle.baselineReads === 1
    && throttle.throttledCode === 'SKIPPED_THROTTLED' && throttle.throttledReads === 0
    && throttle.readsDeltaThrottled === 0
    && ['REFRESHED', 'SKIPPED_UNCHANGED'].includes(throttle.allowedCode) && throttle.allowedReads === 1
    && throttle.readsDeltaAllowed === 1,
  'open Company panel must refresh at most at 10 Hz (12 ticks)', failures);
  check(throttle.windowMonths === 24 && throttle.summaryWindow === '24' && throttle.maxMonths === '24'
    && throttle.selectReadsDelta > 0,
  'Company 12/24-month selector must refresh the real window through the panel', failures);

  // Tab / Shift+Tab trap; Escape closes through the host and restores focus + pause.
  await pressKey('Tab', 'Tab', 9);
  await pressKey('Tab', 'Tab', 9, 8);
  const trapped = await evaluate(`window.sim.companyPanel.panel.dialog.contains(document.activeElement)`);
  check(trapped === true, 'Tab/Shift+Tab must stay trapped inside the Company dialog', failures);
  await pressKey('Escape', 'Escape', 27);
  await sleep(100);
  const closed = await evaluate(`(() => {
    const wrapper = window.sim.companyPanel;
    const panel = wrapper.panel;
    const service = window.sim.companyUi;
    const active = document.activeElement;
    const readsBefore = service.stats().reads;
    const after = panel.refresh(1000000);
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      dialogHidden: panel.dialog.hidden,
      reason: panel.lastCloseReason,
      activeId: active ? active.id : null,
      activeTag: active ? active.tagName : null,
      focusRestored: Boolean(active && (active.id === 'company-trigger' || active.id === 'gl' || active.id === 'gpu')),
      closedCode: after.code,
      closedReads: after.reads,
      closedRenders: after.renders,
      serviceReadsDelta: service.stats().reads - readsBefore,
      wrapperStats: wrapper.stats(),
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(closed.open === false && closed.paused === false && closed.dialogHidden === true
    && closed.reason === 'ESCAPE' && closed.focusRestored === true,
  `Escape must close the Company panel, restore pause mode and focus: ${JSON.stringify(closed)}`, failures);
  check(closed.closedCode === 'SKIPPED_CLOSED' && closed.closedReads === 0 && closed.closedRenders === 0
    && closed.serviceReadsDelta === 0 && closed.wrapperStats.historyScans === 0
    && closed.wrapperStats.xpWrites === 0 && closed.wrapperStats.economyWrites === 0
    && closed.wrapperStats.globalListeners === 0,
  'closed Company panel must stay zero-read/zero-render with structural zero writes', failures);
  check(closed.globalAdds.window === 0 && closed.globalAdds.document === 0,
  'Company panel open/action/close must add zero global listeners', failures);

  // Live game and purchased fleet actor keep running after closing the panel.
  const liveAfter = await evaluate(`(async () => {
    const beforeFrames = window.sim.data().frames;
    await new Promise((resolveWait) => setTimeout(resolveWait, 700));
    const data = window.sim.data();
    const purchases = window.sim.company.evolution.purchases();
    const vehicleId = purchases[0] ? purchases[0].vehicleId : null;
    const actor = vehicleId ? window.sim.fleetActors.get(vehicleId) : null;
    return {
      beforeFrames,
      afterFrames: data.frames,
      tick: data.tick,
      paused: window.sim.params.paused,
      purchases: purchases.length,
      fleetCounts: window.sim.fleetActors.counts(),
      purchasedActorStillPresent: Boolean(actor),
      purchasedActorRouteLength: actor && actor.route ? actor.route.path.length : 0,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(liveAfter.afterFrames > liveAfter.beforeFrames && liveAfter.paused === false,
    'live game must keep advancing frames after closing the Company panel', failures);
  check(liveAfter.purchases === 1 && liveAfter.fleetCounts.taxis === seeded.fleetCounts.taxis + 1
    && liveAfter.purchasedActorStillPresent && liveAfter.purchasedActorRouteLength > 1,
  'purchased taxi actor must remain live in the real fleet after closing and stepping the loop', failures);
  check(liveAfter.globalAdds.window === 0 && liveAfter.globalAdds.document === 0,
    'live loop after Company panel interaction must add zero global listeners', failures);
  check(errors.length === 0, `browser console must have zero errors: ${errors.slice(0, 3).join(' | ')}`, failures);

  const result = {
    ready,
    initial,
    seeded,
    opened: opened ? { ...opened, text: undefined } : null,
    offerFlow,
    upgradeFlow,
    refusal,
    throttle,
    closed: { ...closed, wrapperStats: undefined },
    liveAfter,
    failures,
    consoleErrors: errors.slice(0, 5),
  };
  console.log('Company panel probe:', JSON.stringify(result, null, 2));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 3).join(' | '));
  if (errors.length) console.error('console errors:', errors.slice(0, 5).join(' | '));

  if (!failures.length && !errors.length) {
    console.log('✓ Company panel browser probe passed');
    ws.close();
    await cleanup(0);
  } else {
    for (const failure of failures) console.error('✗', failure);
    for (const error of errors.slice(0, 5)) console.error('✗ console:', error);
    ws.close();
    await cleanup(1);
  }
}

main().catch(async (error) => {
  console.error(error);
  process.exit(1);
});
