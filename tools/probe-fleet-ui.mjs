#!/usr/bin/env node
/**
 * Headless browser probe for PBI 347: fleet/rides panel, mode/ride HUD and
 * atlas/minimap fleet/passenger markers.
 *
 * Starts the static server, opens `/?test` in headless Chrome via the DevTools
 * protocol and verifies the real browser composition:
 *   - closed Fleet/Rides panel does zero reads/renders and the trigger bar has
 *     native Fleet/Rides, KPIs and City buttons; zero global listeners added;
 *   - KeyN opens the single accessible fleet/rides dialog (ignored in editable
 *     targets/other modals) with every authoritative taxi and civilian row
 *     sorted by stable vehicleId, real mode/ride/ETA/profile/health fields,
 *     four native aria-pressed filters and kept-by-filter selected rows;
 *   - selecting a row changes only the camera target (panel stays open), while
 *     invalid/missing vehicles and civilian takeover are refused with real
 *     closed codes shown in the dialog status;
 *   - taking over an active-ride taxi via the native action button closes the
 *     panel, applies MANUAL on the next ticks, preserves ride/claim identity,
 *     binds the single PLAYER seat and updates the read-only HUD projection;
 *   - active-ride HUD projection exposes mode/ride/zones/ETA (or its explicit
 *     unavailable reason)/passenger/service status, never fabricated 0 s;
 *   - the atlas open while a ride is active locks fast travel (ACTIVE_RIDE),
 *     draws real fleet T/C and passenger P/S/D markers from the projection and
 *     lets marker clicks select only the camera target;
 *   - return-to-auto through the panel resumes AUTO with the same ride/claim;
 *   - KeyK still opens KPIs (not the fleet panel), frames keep advancing and
 *     the console stays error-free.
 *
 *   node tools/probe-fleet-ui.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-fleet-ui.mjs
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-fleet-ui-probe-'));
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
    await sleep(50);
  };
  const waitForSim = async (timeoutMs = 120000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (errors.length) return null;
      const ready = await evaluate(`(() => {
        if (!window.sim || !window.sim.fleetPanel || !window.sim.fleetUi
          || !window.sim.taxiHud || !window.sim.taxiService || !window.sim.fleetActors
          || !window.sim.panels) return null;
        const data = window.sim.data();
        if (!(data.frames > 2) || !document.getElementById('loading').hidden) return null;
        return { frames: data.frames, tick: data.tick, paused: window.sim.params.paused };
      })()`).catch(() => null);
      if (ready) return ready;
      await sleep(200);
    }
    return null;
  };
  const waitUntilExpression = async (expression, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await evaluate(expression).catch(() => null);
      if (value) return value;
      await sleep(60);
    }
    return null;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: `${BASE}/?test` });

  const ready = await waitForSim();
  if (!ready) {
    for (const error of errors.slice(0, 5)) console.error('console:', error);
    throw new Error('Game did not reach a ready first frame with the fleet UI');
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
      origDocumentAdd: document.addEventListener.bind(window),
    };
    window.addEventListener = function(...args) { window.__probe.globalAdds.window++; return window.__probe.origWindowAdd(...args); };
    document.addEventListener = function(...args) { window.__probe.globalAdds.document++; return window.__probe.origDocumentAdd(...args); };
    const panel = window.sim.fleetPanel.panel;
    const service = window.sim.fleetUi;
    const closed = panel.refresh(0);
    const closedHost = window.sim.panels.update(0);
    const triggers = [...document.querySelectorAll('#panel-triggers button')].map((button) => ({
      id: button.id,
      label: button.textContent,
      type: button.getAttribute('type'),
      trigger: button.getAttribute('data-panel-trigger'),
      expanded: button.getAttribute('aria-expanded'),
      haspopup: button.getAttribute('aria-haspopup'),
    }));
    const actors = window.sim.fleetActors.list();
    return {
      closedCode: closed.code,
      closedReads: closed.reads,
      closedRenders: closed.renders,
      closedHostCode: closedHost.code,
      serviceReads: service.stats().reads,
      serviceIntents: service.stats().intents,
      serviceListeners: service.stats().listeners,
      serviceStateOwned: service.stats().stateOwned,
      panelOpen: panel.isOpen,
      triggers,
      actorCount: actors.length,
      taxiCount: actors.filter((actor) => actor.driverKind === 'TAXI').length,
      civilianCount: actors.filter((actor) => actor.driverKind === 'CIVILIAN').length,
      hasActiveRideFn: typeof window.sim.hasActiveRide === 'function',
      hasSelectFleetVehicleFn: typeof window.sim.selectFleetVehicle === 'function',
      hudServiceReads: window.sim.taxiHud.stats().reads,
      hudListeners: window.sim.taxiHud.stats().listeners,
      hudStateOwned: window.sim.taxiHud.stats().stateOwned,
      panelTitle: panel.title,
      triggerLabel: panel.trigger ? panel.trigger.textContent : null,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(initial.closedCode === 'SKIPPED_CLOSED' && initial.closedReads === 0 && initial.closedRenders === 0
    && initial.closedHostCode === 'SKIPPED_CLOSED' && initial.serviceReads === 0,
  'closed fleet panel must do zero reads/renders and no service reads', failures);
  check(initial.triggers.length === 4
    && initial.triggers.every((trigger) => trigger.type === 'button' && trigger.label.length > 0 && trigger.trigger),
  'native Fleet/Rides, KPIs, City and Company triggers must be mounted with type=button', failures);
  check(initial.triggers.some((trigger) => trigger.id === 'company-trigger' && trigger.label === 'Company'),
  'Company trigger from PBI 349 must stay mounted', failures);
  check(initial.triggers.some((trigger) => trigger.id === 'fleet-trigger' && trigger.label === 'Fleet/Rides'
    && trigger.haspopup === 'dialog' && trigger.expanded === 'false'),
  'native Fleet/Rides trigger must be mounted and collapsed', failures);
  check(initial.serviceListeners === 0 && initial.serviceStateOwned === false
    && initial.hudListeners === 0 && initial.hudStateOwned === false,
  'fleet UI/HUD services must own no state and add zero listeners', failures);
  check(initial.triggerLabel === 'Fleet/Rides' && initial.panelTitle === 'Fleet and rides',
  'fleet trigger and dialog titles must be documented labels', failures);
  check(initial.hasActiveRideFn && initial.hasSelectFleetVehicleFn,
    'host must expose hasActiveRide and selectFleetVehicle hooks', failures);
  check(initial.globalAdds.window === 0 && initial.globalAdds.document === 0,
    'initialising fleet UI must add zero global listeners', failures);

  // KeyK still opens KPIs, not the fleet panel.
  await pressKey('KeyK', 'k', 75);
  const kpiOpened = await waitUntilExpression(`(() => {
    const active = window.sim.panels.active;
    return active && active.id === 'kpi' ? { id: active.id, fleetOpen: window.sim.fleetPanel.panel.isOpen, paused: window.sim.params.paused } : null;
  })()`, 3000);
  check(Boolean(kpiOpened) && kpiOpened.id === 'kpi' && kpiOpened.fleetOpen === false && kpiOpened.paused === true,
    'KeyK must still open the KPI dialog (not the fleet panel)', failures);
  await pressKey('Escape', 'Escape', 27);
  await sleep(100);
  const kpiClosed = await evaluate(`({ activeId: window.sim.panels.active ? window.sim.panels.active.id : null, paused: window.sim.params.paused })`);
  check(kpiClosed.activeId === null && kpiClosed.paused === false, 'Escape must close the KPI dialog', failures);

  // Wait for a real active ride from the live taxi service.
  const rideInfo = await waitUntilExpression(`(() => {
    const svc = window.sim.taxiService;
    if (!svc) return null;
    const rides = svc.activeRides();
    if (!rides.length) return null;
    const ride = rides.find((entry) => entry.state === 'TO_PICKUP') || rides[0];
    const claim = svc.claimForTaxi(ride.taxiId);
    return {
      rideId: ride.rideId,
      taxiId: ride.taxiId,
      state: ride.state,
      stage: ride.stage,
      pickupZoneId: ride.pickupZoneId,
      dropoffZoneId: ride.dropoffZoneId,
      assignmentId: claim ? claim.assignmentId : null,
      activeRides: rides.length,
      tick: window.sim.data().tick,
    };
  })()`, 20000);
  check(Boolean(rideInfo) && Boolean(rideInfo.rideId) && Boolean(rideInfo.taxiId) && Boolean(rideInfo.assignmentId),
    'live taxi service must dispatch a real active ride with a claim', failures);

  // Editable target ignores N.
  await evaluate(`(() => {
    const input = document.createElement('input');
    input.id = 'probe-editable';
    document.body.appendChild(input);
    input.focus();
  })()`);
  await pressKey('KeyN', 'n', 78);
  const ignoredEditable = await evaluate(`(() => {
    const open = Boolean(window.sim.panels.active);
    document.getElementById('probe-editable').remove();
    return { open, paused: window.sim.params.paused, fleetOpen: window.sim.fleetPanel.panel.isOpen };
  })()`);
  check(ignoredEditable.open === false && ignoredEditable.paused === false && ignoredEditable.fleetOpen === false,
    'N host hotkey must be ignored in editable targets', failures);

  // KeyN opens the accessible fleet/rides dialog while playing.
  await pressKey('KeyN', 'n', 78);
  const opened = await waitUntilExpression(`(() => {
    const active = window.sim.panels.active;
    if (!active || active.id !== 'fleet') return null;
    const panel = window.sim.fleetPanel.panel;
    const dialog = panel.dialog;
    const labelled = document.getElementById(dialog.getAttribute('aria-labelledby'));
    const described = document.getElementById(dialog.getAttribute('aria-describedby'));
    const rows = [...dialog.querySelectorAll('tr[data-vehicle-id]')];
    const rowIds = rows.map((row) => row.getAttribute('data-vehicle-id'));
    const filters = [...dialog.querySelectorAll('[data-fleet-filter]')].map((button) => ({
      id: button.getAttribute('data-fleet-filter'),
      pressed: button.getAttribute('aria-pressed'),
      type: button.getAttribute('type'),
    }));
    const table = dialog.querySelector('table#fleet-table');
    const headers = table ? [...table.querySelectorAll('thead th')].map((th) => th.getAttribute('scope')) : [];
    const selectButtons = [...dialog.querySelectorAll('[data-fleet-select]')];
    const hdr = window.sim.taxiHud.read();
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      role: dialog.getAttribute('role'),
      modal: dialog.getAttribute('aria-modal'),
      labelled: Boolean(labelled && labelled.textContent),
      described: Boolean(described && described.textContent),
      focusInside: dialog.contains(document.activeElement),
      rowCount: rows.length,
      rowIdsSorted: rowIds.every((id, index) => index === 0 || rowIds[index - 1] <= id),
      uniqueRows: new Set(rowIds).size === rowIds.length,
      filters,
      headerScopes: headers,
      selectButtonsNative: selectButtons.length === rows.length
        && selectButtons.every((button) => button.tagName === 'BUTTON' && button.type === 'button' && button.getAttribute('aria-label')),
      panelReads: window.sim.fleetUi.stats().reads,
      hudReads: window.sim.taxiHud.stats().reads,
      hudFresh: window.sim.taxiHud.stats().freshReads,
      hudThrottled: window.sim.taxiHud.stats().throttled,
      hudProjection: {
        ok: hdr.ok,
        mode: hdr.mode,
        etaState: hdr.eta ? hdr.eta.state : null,
        etaReason: hdr.eta ? hdr.eta.reason : null,
        etaText: hdr.etaText,
        accessible: hdr.accessibleText,
      },
      actorCount: window.sim.fleetActors.list().length,
      triggerExpanded: panel.trigger.getAttribute('aria-expanded'),
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`, 4000);
  check(Boolean(opened), 'KeyN must open the fleet/rides dialog while playing', failures);
  if (opened) {
    check(opened.open === true && opened.paused === true && opened.triggerExpanded === 'true',
      'fleet dialog must open as a paused modal through the panel host', failures);
    check(opened.role === 'dialog' && opened.modal === 'true' && opened.labelled && opened.described,
      'fleet dialog needs role=dialog, aria-modal and labelledby/describedby', failures);
    check(opened.focusInside === true, 'focus must enter the fleet dialog', failures);
    check(opened.rowCount === opened.actorCount && opened.uniqueRows && opened.rowIdsSorted,
      'fleet panel must list every authoritative actor sorted by stable vehicleId without duplicates', failures);
    check(opened.filters.length === 4
      && opened.filters.map((filter) => filter.id).join(',') === 'ALL,AVAILABLE,IN_RIDE,BLOCKED'
      && opened.filters.every((filter) => filter.type === 'button' && (filter.pressed === 'true' || filter.pressed === 'false')),
    'fleet panel must expose four native aria-pressed filters', failures);
    check(opened.headerScopes.length >= 9 && opened.headerScopes.every((scope) => scope === 'col')
      && opened.selectButtonsNative === true,
    'fleet table needs th scopes and native type=button row selectors with accessible labels', failures);
    check(opened.globalAdds.window === 0 && opened.globalAdds.document === 0,
      'opening the fleet dialog must add zero global listeners', failures);
  }

  // Focus trap via real Tab keys.
  await pressKey('Tab', 'Tab', 9);
  await pressKey('Tab', 'Tab', 9, 8);
  const trapped = await evaluate(`window.sim.fleetPanel.panel.dialog.contains(document.activeElement)`);
  check(trapped === true, 'Tab/Shift+Tab must stay trapped inside the fleet dialog', failures);

  // Select a taxi row: camera target only, panel stays open.
  const selection = await evaluate(`(() => {
    const panel = window.sim.fleetPanel.panel;
    const dialog = panel.dialog;
    const actors = window.sim.fleetActors.list().slice().sort((a, b) => (a.vehicleId < b.vehicleId ? -1 : a.vehicleId > b.vehicleId ? 1 : 0));
    const taxiId = actors.find((actor) => actor.driverKind === 'TAXI').vehicleId;
    const beforeMode = window.sim.fleetActors.get(taxiId).controlMode;
    const button = dialog.querySelector('[data-fleet-select][aria-pressed]') && [...dialog.querySelectorAll('[data-fleet-select]')].find((node) => node.getAttribute('data-fleet-select') === taxiId);
    if (!button) return null;
    button.click();
    return {
      taxiId,
      beforeMode,
      selectedId: window.sim.fleetActors.selectedVehicleId,
      afterMode: window.sim.fleetActors.get(taxiId).controlMode,
      panelOpen: panel.isOpen,
      paused: window.sim.params.paused,
      status: panel.status.textContent,
      updatedButton: (() => {
        const next = [...panel.dialog.querySelectorAll('[data-fleet-select]')].find((node) => node.getAttribute('data-fleet-select') === taxiId);
        return next ? next.getAttribute('aria-pressed') : null;
      })(),
    };
  })()`);
  check(Boolean(selection) && selection.selectedId === selection.taxiId && selection.afterMode === selection.beforeMode
    && selection.panelOpen === true && selection.paused === true && selection.updatedButton === 'true'
    && /ACCEPTED/.test(selection.status),
  'row selection must change only the camera target, stay open and report ACCEPTED', failures);

  // Filter BLOCKED keeps the selected row visible once, marked kept by filter.
  const filtered = await evaluate(`(() => {
    const panel = window.sim.fleetPanel.panel;
    const dialog = panel.dialog;
    const filterButton = dialog.querySelector('[data-fleet-filter="BLOCKED"]');
    filterButton.click();
    const selectedId = window.sim.fleetActors.selectedVehicleId;
    const rows = [...panel.dialog.querySelectorAll('tr[data-vehicle-id]')];
    const selectedRows = rows.filter((row) => row.getAttribute('data-vehicle-id') === selectedId);
    const keptButton = [...panel.dialog.querySelectorAll('[data-fleet-select]')].find((node) => node.getAttribute('data-fleet-select') === selectedId);
    const activeFilter = panel.dialog.querySelector('[data-fleet-filter="BLOCKED"]');
    const result = {
      filter: window.sim.fleetPanel.filter,
      panelOpen: panel.isOpen,
      rowCount: rows.length,
      selectedRows: selectedRows.length,
      selectedKept: selectedRows[0] ? selectedRows[0].getAttribute('data-kept-by-filter') : null,
      selectedButtonKept: keptButton ? keptButton.getAttribute('data-kept-by-filter') : null,
      filterPressed: activeFilter ? activeFilter.getAttribute('aria-pressed') : null,
      text: panel.dialog.textContent,
      allRowsSorted: rows.every((row, index) => index === 0 || rows[index - 1].getAttribute('data-vehicle-id') <= row.getAttribute('data-vehicle-id')),
    };
    const allButton = panel.dialog.querySelector('[data-fleet-filter="ALL"]');
    if (allButton) allButton.click();
    result.afterAll = window.sim.fleetPanel.filter;
    return result;
  })()`);
  check(filtered.filter === 'BLOCKED' && filtered.panelOpen === true && filtered.selectedRows === 1
    && filtered.selectedKept === 'true' && filtered.selectedButtonKept === 'true'
    && filtered.filterPressed === 'true' && filtered.allRowsSorted === true
    && /kept by filter/.test(filtered.text) && filtered.afterAll === 'ALL',
  'filters must apply before sorting and keep the selected camera target visible once without duplication', failures);

  // Nonexistent selection and civilian takeover refusals are displayed, panel stays open.
  const refusals = await evaluate(`(() => {
    const panel = window.sim.fleetPanel.panel;
    const missing = panel.sendIntent('select', { vehicleId: 'vehicle:missing' });
    const missingStatus = panel.status.textContent;
    const civ = window.sim.fleetActors.list().slice().sort((a, b) => (a.vehicleId < b.vehicleId ? -1 : 1)).find((actor) => actor.driverKind === 'CIVILIAN');
    const civButton = [...panel.dialog.querySelectorAll('[data-fleet-action="take-manual"]')].find((node) => node.getAttribute('data-vehicle-id') === civ.vehicleId);
    civButton.click();
    const civStatus = panel.status.textContent;
    return {
      missingOk: missing.ok,
      missingCode: missing.code,
      missingReason: missing.reason,
      missingStatus,
      civId: civ.vehicleId,
      civTakeOk: panel.isOpen,
      civMode: window.sim.fleetActors.get(civ.vehicleId).controlMode,
      civStatus,
      panelOpen: panel.isOpen,
      paused: window.sim.params.paused,
    };
  })()`);
  check(refusals.missingOk === false && refusals.missingCode === 'REFUSED' && refusals.missingReason === 'UNKNOWN_VEHICLE'
    && /UNKNOWN_VEHICLE/.test(refusals.missingStatus),
  'selecting a nonexistent vehicle must be refused with the real UNKNOWN_VEHICLE code shown', failures);
  check(refusals.panelOpen === true && refusals.paused === true && refusals.civMode === 'AUTO'
    && /REFUSED \[NOT_TAXI\]/.test(refusals.civStatus),
  'civilian takeover must show the real NOT_TAXI refusal and keep the panel open', failures);

  // Inspect the active ride row fields and take over the active-ride taxi.
  const takeover = await evaluate(`(() => {
    const panel = window.sim.fleetPanel.panel;
    const ride = ${rideInfo ? JSON.stringify(rideInfo) : 'null'};
    if (!ride) return null;
    const row = [...panel.dialog.querySelectorAll('tr[data-vehicle-id]')].find((node) => node.getAttribute('data-vehicle-id') === ride.taxiId);
    if (!row) return { error: 'active ride taxi row missing' };
    const rowInfo = {
      mode: row.getAttribute('data-control-mode'),
      rideId: row.getAttribute('data-ride-id'),
      rideState: row.getAttribute('data-ride-state'),
      etaState: row.getAttribute('data-eta-state'),
      etaReason: row.getAttribute('data-eta-reason'),
      etaText: row.querySelector('[data-eta-text]') ? row.querySelector('[data-eta-text]').textContent : null,
      pickupDropoff: row.querySelector('[data-pickup-dropoff]') ? row.querySelector('[data-pickup-dropoff]').textContent : null,
      profile: row.querySelector('[data-profile-version]') ? row.querySelector('[data-profile-version]').textContent : null,
      health: row.querySelector('[data-health-text]') ? row.querySelector('[data-health-text]').textContent : null,
    };
    const selectButton = [...panel.dialog.querySelectorAll('[data-fleet-select]')].find((node) => node.getAttribute('data-fleet-select') === ride.taxiId);
    selectButton.click();
    const takeButton = [...panel.dialog.querySelectorAll('[data-fleet-action="take-manual"]')].find((node) => node.getAttribute('data-vehicle-id') === ride.taxiId);
    takeButton.click();
    return {
      rowInfo,
      open: panel.isOpen,
      closeReason: panel.lastCloseReason,
      paused: window.sim.params.paused,
      selectedId: window.sim.fleetActors.selectedVehicleId,
      portCalls: window.sim.fleetUi.stats().portCalls,
      status: panel.status.textContent,
      statusHidden: panel.status.getAttribute('data-empty'),
    };
  })()`);
  check(Boolean(takeover) && !takeover.error, `active ride taxi row must exist: ${takeover ? takeover.error : 'missing'}`, failures);
  if (takeover && !takeover.error) {
    check(takeover.rowInfo.mode === 'AUTO' && takeover.rowInfo.rideId === rideInfo.rideId
      && !/0 s/.test(takeover.rowInfo.etaText || ''),
    'active ride row must expose real rideId and truthful ETA text', failures);
    check(takeover.rowInfo.pickupDropoff.includes(rideInfo.pickupZoneId) || takeover.rowInfo.pickupDropoff.includes('unavailable'),
      'active ride row must expose real pickup/dropoff zones or explicit unavailable reason', failures);
    if (takeover.rowInfo.etaState === 'UNAVAILABLE') {
      check(Boolean(takeover.rowInfo.etaReason) && /unavailable \(/.test(takeover.rowInfo.etaText || '') && !/0 s/.test(takeover.rowInfo.etaText || ''),
        'unavailable ETA row must show its closed reason instead of 0 s', failures);
    }
    check(takeover.open === false && takeover.closeReason === 'ACCEPTED_INTENT' && takeover.paused === false,
      'accepted takeover must close the fleet panel and resume simulation', failures);
    check(takeover.selectedId === rideInfo.taxiId && takeover.portCalls.select >= 1 && takeover.portCalls.takeover >= 1,
      'takeover must run through the real selection/takeover ports', failures);
  }

  // Wait for the real domain to apply MANUAL takeover on the active-ride taxi.
  const manualApplied = await waitUntilExpression(`(() => {
    const ride = ${rideInfo ? JSON.stringify(rideInfo) : 'null'};
    if (!ride) return null;
    const actor = window.sim.fleetActors.get(ride.taxiId);
    if (!actor || actor.controlMode !== 'MANUAL') return null;
    if (window.sim.fleetActors.playerVehicleId !== ride.taxiId) return null;
    if (!window.sim.taxiDrive || window.sim.taxiDrive.vehicleId !== ride.taxiId) return null;
    const seats = window.sim.fleetActors.list().filter((entry) => entry.playerSeat);
    const svc = window.sim.taxiService;
    const active = svc.activeRides().find((entry) => entry.rideId === ride.rideId) || null;
    const claim = svc.claimForTaxi(ride.taxiId);
    const frame = window.sim.passengers.frame();
    const hud = window.sim.taxiHud.read();
    const eta = hud.ride ? hud.ride.eta : hud.eta;
    const passengerRide = frame && frame.rideId === ride.rideId;
    return {
      mode: actor.controlMode,
      seatId: window.sim.fleetActors.playerVehicleId,
      seatCount: seats.length,
      driveBind: window.sim.taxiDrive.vehicleId,
      rideId: active ? active.rideId : null,
      claimSame: Boolean(claim && claim.assignmentId === ride.assignmentId),
      hudOk: hud.ok,
      hudMode: hud.mode,
      hudSeatKind: hud.seatKind,
      hudSeatVehicleId: hud.seatVehicleId,
      hudRideId: hud.ride ? hud.ride.rideId : null,
      hudEtaState: eta ? eta.state : null,
      hudEtaReason: eta ? eta.reason : null,
      hudEtaText: hud.etaText,
      hudEtaNoZero: !(eta && eta.state === 'UNAVAILABLE' && /0 s/.test(hud.etaText || '')),
      hudPassengerAvailable: hud.passenger.available,
      hudPassengerPhase: hud.passenger.phase,
      hudPassengerOccupancy: hud.passenger.occupancy,
      framePhase: frame ? frame.phase : null,
      frameOccupancy: frame ? frame.occupancy : null,
      hudServiceAvailable: hud.service.available,
      hudServiceActiveRides: hud.service.activeRides,
      hudServiceClaims: hud.service.claims,
      hudServiceText: hud.serviceText,
      hudAccessible: hud.accessibleText,
      hudServiceAccessible: Boolean(hud.accessibleText),
      hudMarkers: hud.markers.markerCount,
      hudVehicleMarkers: hud.markers.vehicleMarkerCount,
      hudPassengerMarkers: hud.markers.passengerMarkerCount,
      passengerRide,
      frameMarkers: frame ? frame.markers.length : -1,
      frameOmissions: frame ? frame.omissions.length : -1,
    };
  })()`, 8000);
  check(Boolean(manualApplied), 'takeover must apply MANUAL with the fleet taxi as single PLAYER seat and host driver', failures);
  if (manualApplied) {
    check(manualApplied.mode === 'MANUAL' && manualApplied.seatId === rideInfo.taxiId && manualApplied.seatCount === 1
      && manualApplied.driveBind === rideInfo.taxiId,
    'active-ride taxi takeover must bind one PLAYER seat with MANUAL control and host driver', failures);
    check(manualApplied.rideId === rideInfo.rideId && manualApplied.claimSame === true,
      'takeover must preserve the exact rideId and dispatcher claim', failures);
    check(manualApplied.hudOk === true && manualApplied.hudMode === 'MANUAL' && manualApplied.hudSeatKind === 'FLEET_TAXI'
      && manualApplied.hudSeatVehicleId === rideInfo.taxiId,
    'HUD projection must show authoritative MANUAL fleet seat after takeover', failures);
    check(manualApplied.hudRideId === rideInfo.rideId && manualApplied.hudEtaNoZero === true
      && manualApplied.hudEtaState !== null && (manualApplied.hudEtaState !== 'UNAVAILABLE' || Boolean(manualApplied.hudEtaReason)),
    'HUD projection must show active ride id and truthful ETA status/reason', failures);
    check(manualApplied.hudPassengerAvailable === true && manualApplied.hudPassengerPhase === manualApplied.framePhase
      && manualApplied.hudPassengerOccupancy === manualApplied.frameOccupancy,
    'HUD passenger phase/occupancy must match the real passenger frame', failures);
    check(manualApplied.hudServiceAvailable === true && Number.isInteger(manualApplied.hudServiceActiveRides)
      && /active rides/.test(manualApplied.hudServiceText),
    'HUD service status must show real taxi service counts', failures);
    check(manualApplied.hudVehicleMarkers === initial.actorCount
      && manualApplied.hudPassengerMarkers === manualApplied.frameMarkers
      && manualApplied.hudServiceAccessible === true,
    'HUD/marker projection must include every fleet actor and real passenger markers', failures);
  }

  // Atlas while ride is active: real markers, fast travel lock, marker click selects only.
  await pressKey('Tab', 'Tab', 9);
  const atlasOpened = await waitUntilExpression(`(() => {
    if (!window.sim.atlas || !window.sim.atlas.open) return null;
    const stats = window.sim.atlas.stats();
    const hud = window.sim.taxiHud.read();
    const frame = window.sim.passengers.frame();
    const activeMarker = hud.markers.markers.find((marker) => marker.kind === 'VEHICLE' && marker.vehicleId === ${JSON.stringify(rideInfo ? rideInfo.taxiId : null)});
    const frameMarkersMatch = frame.markers.every((marker) => {
      const found = hud.markers.markers.find((entry) => entry.kind === 'PASSENGER' && entry.markerId === marker.markerId);
      return Boolean(found && found.x === marker.position.x && found.z === marker.position.z);
    });
    return {
      open: window.sim.atlas.open,
      paused: window.sim.params.paused,
      stats,
      markerCount: hud.markers.markerCount,
      vehicleMarkerCount: hud.markers.vehicleMarkerCount,
      passengerMarkerCount: hud.markers.passengerMarkerCount,
      frameMarkerCount: frame.markers.length,
      frameOmissionCount: frame.omissions.length,
      frameMarkersMatch,
      activeTaxiMarked: Boolean(activeMarker && activeMarker.activeRideTaxi === true),
      activeTaxiSelected: Boolean(activeMarker && activeMarker.selected === true),
      inViewportLinks: stats.markerLinks.filter((link) => link.x >= 0 && link.y >= 0
        && link.x + link.w <= innerWidth && link.y + link.h <= innerHeight && link.vehicleId !== ${JSON.stringify(rideInfo ? rideInfo.taxiId : null)}),
    };
  })()`, 4000);
  check(Boolean(atlasOpened), 'Tab must open the atlas while a ride is active', failures);
  if (atlasOpened) {
    check(atlasOpened.open === true && atlasOpened.paused === true, 'atlas must pause the host like the base map', failures);
    check(atlasOpened.stats.locked === true && atlasOpened.stats.lockReason === 'ACTIVE_RIDE',
      'atlas fast travel must be locked with ACTIVE_RIDE while a real ride is active', failures);
    check(atlasOpened.stats.markerCount === atlasOpened.markerCount
      && atlasOpened.stats.vehicleMarkerCount === initial.actorCount
      && atlasOpened.stats.passengerMarkerCount === atlasOpened.frameMarkerCount
      && atlasOpened.frameMarkersMatch === true
      && atlasOpened.stats.omissions === atlasOpened.frameOmissionCount,
    'atlas marker stats must match the real fleet/passenger marker projection', failures);
    check(atlasOpened.stats.markerLinks.length >= initial.actorCount,
      'atlas must expose clickable links for real fleet markers', failures);
    check(atlasOpened.activeTaxiMarked === true, 'active ride taxi must be marked in the projection during takeover', failures);
  }

  // Click a real fleet marker link in the atlas: selects camera target only, stays open.
  const markerClick = await evaluate(`(() => {
    if (!window.sim.atlas.open) return null;
    const stats = window.sim.atlas.stats();
    const canvas = [...document.querySelectorAll('canvas')].find((node) => (node.getAttribute('aria-label') || '').startsWith('City map'));
    if (!canvas) return { error: 'atlas canvas missing' };
    const ride = ${rideInfo ? JSON.stringify(rideInfo) : 'null'};
    const link = stats.markerLinks.find((entry) => entry.x >= 0 && entry.y >= 0
      && entry.x + entry.w <= innerWidth && entry.y + entry.h <= innerHeight
      && entry.vehicleId !== (ride ? ride.taxiId : null));
    if (!link) return { error: 'no in-viewport fleet marker link', linkCount: stats.markerLinks.length };
    const before = window.sim.fleetActors.list().find((actor) => actor.vehicleId === link.vehicleId);
    const frameBefore = window.sim.passengers.frame();
    const x = link.x + link.w / 2;
    const y = link.y + link.h / 2;
    canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y, bubbles: true }));
    canvas.dispatchEvent(new PointerEvent('pointerdown', { clientX: x, clientY: y, bubbles: true, button: 0, pointerId: 1 }));
    const statsAfter = window.sim.atlas.stats();
    const after = window.sim.fleetActors.list().find((actor) => actor.vehicleId === link.vehicleId);
    const active = window.sim.taxiService.activeRides().find((entry) => entry.rideId === (ride ? ride.rideId : null)) || null;
    return {
      vehicleId: link.vehicleId,
      selectedId: window.sim.fleetActors.selectedVehicleId,
      atlasOpen: window.sim.atlas.open,
      paused: window.sim.params.paused,
      modeBefore: before ? before.controlMode : null,
      modeAfter: after ? after.controlMode : null,
      lastRefusal: statsAfter.lastRefusal,
      rideSame: Boolean(active && active.rideId === (ride ? ride.rideId : null)),
      frameSame: window.sim.passengers.frame().rideId === (frameBefore ? frameBefore.rideId : null),
      clicks: statsAfter.markerLinks.length,
    };
  })()`);
  check(Boolean(markerClick) && !markerClick.error, `atlas fleet marker click must work: ${markerClick ? markerClick.error : 'missing'}`, failures);
  if (markerClick && !markerClick.error) {
    check(markerClick.selectedId === markerClick.vehicleId && markerClick.atlasOpen === true && markerClick.paused === true
      && markerClick.modeBefore === markerClick.modeAfter && markerClick.lastRefusal === null
      && markerClick.rideSame === true && markerClick.frameSame === true,
    'atlas marker click must select only the camera target and preserve ride/mode state', failures);
  }

  // Fast travel is refused while the ride is active (Home key through atlas).
  const lockCheck = await evaluate(`(() => {
    const before = { x: window.sim.state.x, z: window.sim.state.z, tick: window.sim.data().tick };
    window.sim.atlas.key('Home');
    const stats = window.sim.atlas.stats();
    return {
      open: window.sim.atlas.open,
      paused: window.sim.params.paused,
      lastRefusal: stats.lastRefusal,
      moved: Math.hypot(window.sim.state.x - before.x, window.sim.state.z - before.z),
      tickSame: window.sim.data().tick === before.tick,
    };
  })()`);
  check(lockCheck.open === true && lockCheck.paused === true
    && lockCheck.lastRefusal && lockCheck.lastRefusal.reason === 'ACTIVE_RIDE_LOCK'
    && lockCheck.moved === 0 && lockCheck.tickSame === true,
  'atlas fast travel while a ride is active must be refused with ACTIVE_RIDE_LOCK and no teleport', failures);

  // Escape closes atlas and restores play.
  await pressKey('Escape', 'Escape', 27);
  await sleep(120);
  const atlasClosed = await evaluate(`({ open: window.sim.atlas.open, paused: window.sim.params.paused })`);
  check(atlasClosed.open === false && atlasClosed.paused === false, 'Escape must close the atlas and restore play', failures);

  // Return to AUTO through the fleet panel: accepted action closes and preserves ride.
  await pressKey('KeyN', 'n', 78);
  const reopened = await waitUntilExpression(`window.sim.panels.active && window.sim.panels.active.id === 'fleet' && window.sim.fleetPanel.panel.isOpen`, 3000);
  check(Boolean(reopened), 'KeyN must reopen the fleet dialog for return-to-auto', failures);
  const returnAuto = await evaluate(`(() => {
    const panel = window.sim.fleetPanel.panel;
    const ride = ${rideInfo ? JSON.stringify(rideInfo) : 'null'};
    if (!ride) return null;
    const row = [...panel.dialog.querySelectorAll('tr[data-vehicle-id]')].find((node) => node.getAttribute('data-vehicle-id') === ride.taxiId);
    if (!row) return { error: 'row missing on reopen' };
    const button = [...panel.dialog.querySelectorAll('[data-fleet-action="return-to-auto"]')].find((node) => node.getAttribute('data-vehicle-id') === ride.taxiId);
    if (!button) return { error: 'return button missing' };
    const modeBefore = window.sim.fleetActors.get(ride.taxiId).controlMode;
    button.click();
    return {
      modeBefore,
      open: panel.isOpen,
      closeReason: panel.lastCloseReason,
      status: panel.status.textContent,
      paused: window.sim.params.paused,
    };
  })()`);
  check(Boolean(returnAuto) && !returnAuto.error && returnAuto.modeBefore === 'MANUAL'
    && returnAuto.open === false && returnAuto.closeReason === 'ACCEPTED_INTENT' && returnAuto.paused === false,
  'accepted return-to-auto must close the fleet panel and resume simulation', failures);
  const returned = await waitUntilExpression(`(() => {
    const ride = ${rideInfo ? JSON.stringify(rideInfo) : 'null'};
    if (!ride) return null;
    const actor = window.sim.fleetActors.get(ride.taxiId);
    if (!actor || actor.controlMode !== 'AUTO') return null;
    if (window.sim.fleetActors.playerVehicleId !== null) return null;
    if (window.sim.taxiDrive !== null) return null;
    const seats = window.sim.fleetActors.list().filter((entry) => entry.playerSeat);
    const svc = window.sim.taxiService;
    const active = svc.activeRides().find((entry) => entry.rideId === ride.rideId) || null;
    const claim = svc.claimForTaxi(ride.taxiId);
    const hud = window.sim.taxiHud.read();
    return {
      mode: actor.controlMode,
      seatCount: seats.length,
      drive: window.sim.taxiDrive,
      rideId: active ? active.rideId : null,
      claimSame: Boolean(claim && claim.assignmentId === ride.assignmentId),
      hudMode: hud.mode,
      hudSeatKind: hud.seatKind,
      hudRideId: hud.ride ? hud.ride.rideId : null,
      hudEtaState: hud.ride ? hud.ride.eta.state : null,
      hudEtaReason: hud.ride ? hud.ride.eta.reason : null,
      hudEtaText: hud.etaText,
    };
  })()`, 8000);
  check(Boolean(returned), 'return-to-auto must resume AUTO on the same taxi and release the PLAYER seat', failures);
  if (returned) {
    check(returned.mode === 'AUTO' && returned.seatCount === 0 && returned.drive === null
      && returned.rideId === rideInfo.rideId && returned.claimSame === true,
    'return-to-auto must keep the same ride/claim and clear the player seat', failures);
    check(returned.hudMode === 'AUTO' && returned.hudSeatKind === 'HERO' && returned.hudRideId === rideInfo.rideId
      && returned.hudEtaState !== null && (returned.hudEtaState !== 'UNAVAILABLE' || Boolean(returned.hudEtaReason)),
    'HUD must follow the return to AUTO while keeping the same active ride/ETA truth', failures);
  }

  // Other modals keep their keys and ignore N; no new global listeners.
  await pressKey('KeyO', 'o', 79);
  const settingsOpen = await waitUntilExpression(`window.sim.panels.active && window.sim.panels.active.id === 'settings'`, 3000);
  check(Boolean(settingsOpen), 'O must still open the settings dialog', failures);
  await pressKey('KeyN', 'n', 78);
  const modalConflict = await evaluate(`({
    activeId: window.sim.panels.active ? window.sim.panels.active.id : null,
    fleetOpen: window.sim.fleetPanel.panel.isOpen,
    globalAdds: { ...window.__probe.globalAdds },
  })`);
  check(modalConflict.activeId === 'settings' && modalConflict.fleetOpen === false,
    'N must be ignored while another modal is visible', failures);
  check(modalConflict.globalAdds.window === 0 && modalConflict.globalAdds.document === 0,
    'fleet UI interactions must add zero global listeners', failures);
  await pressKey('Escape', 'Escape', 27);
  await sleep(100);

  // Final health: ready, frames advancing, no console errors.
  const before = await evaluate(`(() => ({ frames: window.sim.data().frames, tick: window.sim.data().tick, paused: window.sim.params.paused, active: window.sim.panels.active ? window.sim.panels.active.id : null }))()`);
  await sleep(350);
  const after = await evaluate(`(() => ({ frames: window.sim.data().frames, tick: window.sim.data().tick, paused: window.sim.params.paused, active: window.sim.panels.active ? window.sim.panels.active.id : null, fleetStats: window.sim.fleetUi.stats(), hudStats: window.sim.taxiHud.stats(), panelStats: window.sim.fleetPanel.stats() }))()`);
  check(after.frames > before.frames && after.tick > before.tick && after.paused === false && after.active === null,
    'live simulation must keep advancing after fleet UI interactions', failures);
  check(after.fleetStats.listeners === 0 && after.fleetStats.stateOwned === false
    && after.hudStats.listeners === 0 && after.hudStats.stateOwned === false
    && after.panelStats.globalListeners === 0,
  'final fleet UI/HUD stats must report zero listeners and no owned state', failures);
  check(after.hudStats.hudReads > 0 && after.hudStats.throttled > 0,
    'HUD projection must be read at a throttled cadence while visible', failures);

  const result = {
    ready,
    initial,
    kpiOpened,
    rideInfo,
    ignoredEditable,
    opened,
    trapped,
    selection,
    filtered,
    refusals,
    takeover,
    manualApplied,
    atlasOpened,
    markerClick,
    lockCheck,
    atlasClosed,
    reopened,
    returnAuto,
    returned,
    settingsOpen,
    modalConflict,
    before,
    after,
    failures,
  };
  const printable = {
    ...result,
    atlasOpened: result.atlasOpened ? {
      ...result.atlasOpened,
      stats: {
        ...result.atlasOpened.stats,
        markerLinks: `[${result.atlasOpened.stats.markerLinks.length} links]`,
      },
      inViewportLinks: `[${result.atlasOpened.inViewportLinks.length} links]`,
    } : result.atlasOpened,
  };
  console.log('fleet-ui probe:', JSON.stringify(printable, null, 2));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 3).join(' | '));
  if (errors.length) console.error('console errors:', errors.slice(0, 5).join(' | '));

  if (!failures.length && !errors.length) {
    console.log('✓ fleet/rides UI, mode HUD and marker browser probe passed');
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
