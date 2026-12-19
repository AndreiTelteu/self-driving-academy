#!/usr/bin/env node
/**
 * Headless browser probe for PBI 348: live economy HUD, KPI history panel and
 * City dashboard/consequence feedback.
 *
 * Starts the static server, opens `/?test` in headless Chrome via the DevTools
 * protocol and verifies the real browser composition:
 *   - closed KPI/City panels do zero reads/renders and native KPI/City buttons
 *     exist; zero window/document listeners are added by the UI;
 *   - the live economy HUD is one role=status strip with simulated day/month
 *     labels, zero listeners and throttled changed-line updates;
 *   - K host hotkey opens the accessible KPI dialog only while playing (ignored
 *     in an editable target and while another modal is open), moves focus to
 *     Close, traps Tab/Shift+Tab, closes on Escape through the host with focus
 *     restored, refreshes <=10 Hz and renders six charts with captioned tables,
 *     th scopes, projection status and the real 24-month selector;
 *   - a real quote→settlement→review KPI update appears in the live HUD, the
 *     KPI dialog and the consequence strip (first day NO_BASELINE, never a
 *     decline, no forbidden copy, mission plan NONE xpGranted 0);
 *   - the City dialog reports missing ride lifecycle/ETA owners as UNAVAILABLE
 *     with closed reasons while real health counts/blocked zero and consequence
 *     state are shown; console stays error-free and frames keep advancing.
 *
 *   node tools/probe-kpi-city-ui.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-kpi-city-ui.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_PORT || 5210);
const DEBUG_PORT = Number(process.env.PROBE_DEBUG_PORT || 9343);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-kpi-city-probe-'));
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
        if (!window.sim || !window.sim.kpiPanel || !window.sim.cityPanel
          || !window.sim.economyHud || !window.sim.consequenceHud || !window.sim.economy) return null;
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
    throw new Error('Game did not reach a ready first frame with the KPI/City UI');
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
    const kpiPanel = window.sim.kpiPanel.panel;
    const cityPanel = window.sim.cityPanel.panel;
    const kpiClosed = kpiPanel.refresh(0);
    const cityClosed = cityPanel.refresh(0);
    const economyHud = document.getElementById('economy-hud');
    const consequenceHud = document.getElementById('city-consequence-hud');
    const triggers = [...document.querySelectorAll('#panel-triggers button')].map((button) => ({
      id: button.id,
      label: button.textContent,
      type: button.getAttribute('type'),
      trigger: button.getAttribute('data-panel-trigger'),
    }));
    return {
      kpiClosedCode: kpiClosed.code,
      kpiClosedReads: kpiClosed.reads,
      kpiClosedRenders: kpiClosed.renders,
      cityClosedCode: cityClosed.code,
      cityClosedReads: cityClosed.reads,
      cityClosedRenders: cityClosed.renders,
      kpiServiceReads: window.sim.kpiUi.stats().reads,
      cityServiceReads: window.sim.cityUi.stats().reads,
      triggers,
      economyHudPresent: Boolean(economyHud),
      economyHudRole: economyHud ? economyHud.getAttribute('role') : null,
      economyHudStatusCount: economyHud ? economyHud.querySelectorAll('[role="status"]').length : -1,
      economyHudListeners: window.sim.economyHud.stats().listeners,
      economyHudHistoryScans: window.sim.economyHud.stats().historyScans,
      economyHudText: economyHud ? economyHud.textContent : '',
      consequenceHidden: consequenceHud ? consequenceHud.hidden : null,
      consequenceRole: consequenceHud ? consequenceHud.getAttribute('role') : null,
      consequenceStats: window.sim.consequenceHud.stats(),
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(initial.kpiClosedCode === 'SKIPPED_CLOSED' && initial.kpiClosedReads === 0 && initial.kpiClosedRenders === 0,
    'closed KPI panel must do zero reads/renders', failures);
  check(initial.cityClosedCode === 'SKIPPED_CLOSED' && initial.cityClosedReads === 0 && initial.cityClosedRenders === 0,
    'closed City panel must do zero reads/renders', failures);
  check(initial.kpiServiceReads === 0 && initial.cityServiceReads === 0,
    'closed KPI/City panels must not call service reads', failures);
  check(initial.triggers.length === 4
    && initial.triggers.every((trigger) => trigger.type === 'button' && trigger.label.length > 0 && trigger.trigger),
  'native Fleet/Rides, KPIs, City and Company buttons must be mounted with type=button', failures);
  check(initial.triggers.some((trigger) => trigger.id === 'kpi-trigger' && trigger.label === 'KPIs')
    && initial.triggers.some((trigger) => trigger.id === 'city-trigger' && trigger.label === 'City')
    && initial.triggers.some((trigger) => trigger.id === 'fleet-trigger' && trigger.label === 'Fleet/Rides')
    && initial.triggers.some((trigger) => trigger.id === 'company-trigger' && trigger.label === 'Company'),
  'native trigger labels must be KPIs, City, Fleet/Rides and Company', failures);
  check(initial.economyHudPresent && initial.economyHudRole === 'status' && initial.economyHudStatusCount === 0
    && initial.economyHudListeners === 0 && initial.economyHudHistoryScans === 0,
  'live economy HUD must be one role=status strip with zero listeners and zero history scans', failures);
  check(/Simulated day/.test(initial.economyHudText) && /Simulated month/.test(initial.economyHudText),
    'live economy HUD must label simulated day and month', failures);
  check(initial.consequenceHidden === true && initial.consequenceRole === 'status'
    && initial.consequenceStats.historyRebuilds === 0 && initial.consequenceStats.xpLossMessages === 0,
  'consequence HUD must be a single hidden role=status strip before the first commercial event', failures);
  check(initial.globalAdds.window === 0 && initial.globalAdds.document === 0,
    'initialising KPI/City/HUD UI must add zero global listeners', failures);

  // KeyK ignored in an editable target.
  await evaluate(`(() => {
    const input = document.createElement('input');
    input.id = 'probe-editable';
    document.body.appendChild(input);
    input.focus();
  })()`);
  await pressKey('KeyK', 'k', 75);
  const ignoredEditable = await evaluate(`(() => {
    const open = Boolean(window.sim.panels.active);
    document.getElementById('probe-editable').remove();
    const trigger = document.getElementById('kpi-trigger');
    trigger.focus();
    const focused = document.activeElement ? document.activeElement.id : null;
    return { open, paused: window.sim.params.paused, focused };
  })()`);
  check(ignoredEditable.open === false && ignoredEditable.paused === false && ignoredEditable.focused === 'kpi-trigger',
    'K host hotkey must be ignored in input/textarea/select editable targets', failures);

  // KeyK opens the KPI dialog while playing.
  await pressKey('KeyK', 'k', 75);
  const opened = await waitUntilExpression(`(() => {
    const active = window.sim.panels.active;
    if (!active || active.id !== 'kpi') return null;
    const panel = window.sim.kpiPanel.panel;
    const dialog = panel.dialog;
    const labelled = document.getElementById(dialog.getAttribute('aria-labelledby'));
    const described = document.getElementById(dialog.getAttribute('aria-describedby'));
    const charts = [...dialog.querySelectorAll('[data-kpi-chart]')];
    const tables = [...dialog.querySelectorAll('table')];
    const summary = document.getElementById('kpi-summary');
    const select = document.getElementById('kpi-window-select');
    const text = dialog.textContent;
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      role: dialog.getAttribute('role'),
      modal: dialog.getAttribute('aria-modal'),
      labelled: Boolean(labelled && labelled.textContent),
      described: Boolean(described && described.textContent),
      focusInside: dialog.contains(document.activeElement),
      focusedClose: document.activeElement ? document.activeElement.getAttribute('data-panel-close') : null,
      chartCount: charts.length,
      chartIds: charts.map((chart) => chart.getAttribute('data-kpi-chart')),
      chartMetadata: charts.every((chart) => chart.getAttribute('data-period')
        && chart.getAttribute('data-unit')
        && chart.getAttribute('data-observation-count') !== null),
      chartPointsAccessible: charts.every((chart) => {
        const points = [...chart.querySelectorAll('[data-kpi-point]')];
        return points.length > 0 && points.every((point) => point.getAttribute('tabindex') === '0'
          && point.getAttribute('title') && point.getAttribute('aria-label'));
      }),
      tableCount: tables.length,
      tableSemantics: tables.every((table) => table.querySelector('caption')
        && table.querySelector('th[scope="col"]')
        && table.querySelector('th[scope="row"]')
        && table.getAttribute('tabindex') === '0'),
      monthRows: document.getElementById('kpi-table-months')
        ? document.querySelectorAll('#kpi-table-months tbody tr').length : -1,
      histogramRows: document.getElementById('kpi-table-histogram')
        ? document.querySelectorAll('#kpi-table-histogram tbody tr').length : -1,
      windowMonths: summary ? summary.getAttribute('data-window-months') : null,
      maxMonths: summary ? summary.getAttribute('data-max-months') : null,
      projectionState: summary ? summary.getAttribute('data-projection-state') : null,
      selectValue: select ? select.value : null,
      text,
      forbidden: /-\\s*XP|\\bloss\\b|\\bpenalt|negative\\s+XP/i.test(text),
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(Boolean(opened), 'K hotkey must open the KPI dialog while playing', failures);
  if (opened) {
    check(opened.open && opened.paused === true, 'KPI dialog must open paused via the host pause port', failures);
    check(opened.role === 'dialog' && opened.modal === 'true' && opened.labelled && opened.described,
      'KPI dialog needs role=dialog, aria-modal, aria-labelledby/desc', failures);
    check(opened.focusInside && opened.focusedClose === 'kpi', 'focus must move to Close on open', failures);
    check(opened.chartCount === 6 && opened.chartMetadata && opened.chartPointsAccessible,
      'KPI panel must render six charts with period/unit/observations and keyboard-accessible points/tooltips', failures);
    check(opened.tableCount >= 7 && opened.tableSemantics,
      'every KPI chart/table needs caption, th scope=col/row and keyboard-focusable table', failures);
    check(opened.monthRows >= 1 && opened.histogramRows === 6,
      'KPI table must have stable month rows and six histogram rows 0-5', failures);
    check(opened.windowMonths === '12' && opened.maxMonths === '24' && opened.selectValue === '12',
      'KPI panel default window must be 12 simulated months (max 24)', failures);
    check(opened.projectionState === 'INSUFFICIENT_DATA',
      'fresh KPI world without events must show INSUFFICIENT_DATA projection', failures);
    check(/Simulated day/.test(opened.text) && /simulated month/.test(opened.text),
      'KPI panel must show simulated day/month labels', failures);
    check(opened.forbidden === false, 'KPI panel must not contain forbidden XP copy', failures);
    check(opened.globalAdds.window === 0 && opened.globalAdds.document === 0,
      'opening KPI dialog must add zero global listeners', failures);
  }

  // Tab/Shift+Tab stay inside; K while another modal is visible does nothing.
  await pressKey('Tab', 'Tab', 9);
  await pressKey('Tab', 'Tab', 9, 8);
  const trapped = await evaluate(`window.sim.kpiPanel.panel.dialog.contains(document.activeElement)`);
  check(trapped === true, 'Tab/Shift+Tab must stay trapped inside the KPI dialog', failures);

  // Selector switch to 24 simulated months causes a real refreshed projection.
  const selector = await evaluate(`(() => {
    const select = document.getElementById('kpi-window-select');
    const before = window.sim.kpiUi.stats().reads;
    select.value = '24';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      readsBefore: before,
      readsAfter: window.sim.kpiUi.stats().reads,
      windowMonths: document.getElementById('kpi-summary').getAttribute('data-window-months'),
    };
  })()`);
  check(selector.readsAfter > selector.readsBefore && selector.windowMonths === '24',
    'KPI period selector must refresh to the 24-month maximum window', failures);

  // Open refresh throttle <=10 Hz.
  const throttle = await evaluate(`(() => {
    const panel = window.sim.kpiPanel.panel;
    const service = window.sim.kpiUi;
    const readsBefore = service.stats().reads;
    const lastTick = panel.stats().lastOutcome && Number.isInteger(panel.stats().lastOutcome.tick)
      ? panel.stats().lastOutcome.tick : 0;
    const throttled = panel.refresh(lastTick + 6);
    const readsMid = service.stats().reads;
    const allowed = panel.refresh(lastTick + 18);
    return {
      throttledCode: throttled.code,
      throttledReads: throttled.reads,
      readsDeltaThrottled: readsMid - readsBefore,
      allowedCode: allowed.code,
      allowedReads: allowed.reads,
      readsDeltaAllowed: service.stats().reads - readsMid,
    };
  })()`);
  check(throttle.throttledCode === 'SKIPPED_THROTTLED' && throttle.throttledReads === 0 && throttle.readsDeltaThrottled === 0,
    'open KPI panel must throttle refreshes faster than 10 Hz', failures);
  check(['REFRESHED', 'SKIPPED_UNCHANGED'].includes(throttle.allowedCode) && throttle.allowedReads === 1,
    'open KPI panel must read on the 12-tick cadence', failures);

  // Escape closes through the host and restores focus; closed stays zero-read.
  await pressKey('Escape', 'Escape', 27);
  await sleep(80);
  const closed = await evaluate(`(() => {
    const panel = window.sim.kpiPanel.panel;
    const active = document.activeElement;
    const readsBefore = window.sim.kpiUi.stats().reads;
    const after = panel.refresh(100);
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      dialogHidden: panel.dialog.hidden,
      reason: panel.lastCloseReason,
      activeId: active ? active.id : null,
      activeTag: active ? active.tagName : null,
      previousFocusRestored: Boolean(active && active.id === 'kpi-trigger'),
      onCanvas: Boolean(active && (active.id === 'gl' || active.id === 'gpu') && !active.hidden),
      closedRefresh: after.code,
      closedReads: after.reads,
      closedRenders: after.renders,
      readsDelta: window.sim.kpiUi.stats().reads - readsBefore,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(closed.open === false && closed.paused === false && closed.dialogHidden === true && closed.reason === 'ESCAPE',
    'Escape must close the KPI dialog through the host and restore pause mode', failures);
  check(closed.previousFocusRestored === true || closed.onCanvas === true,
    `closing the KPI dialog must restore the previous focus (active: ${closed.activeId || closed.activeTag})`, failures);
  check(closed.closedRefresh === 'SKIPPED_CLOSED' && closed.closedReads === 0 && closed.closedRenders === 0
    && closed.readsDelta === 0, 'closed KPI panel must remain zero-read/zero-render', failures);

  // While another modal is open, K must not swap/open the KPI panel.
  await pressKey('KeyO', 'o', 79);
  const settingsOpen = await waitUntilExpression(`window.sim.panels.active && window.sim.panels.active.id === 'settings'`);
  check(Boolean(settingsOpen), 'O must open the existing settings dialog for modal conflict check', failures);
  await pressKey('KeyK', 'k', 75);
  const modalCheck = await evaluate(`({ activeId: window.sim.panels.active ? window.sim.panels.active.id : null, kpiOpen: window.sim.kpiPanel.panel.isOpen })`);
  check(modalCheck.activeId === 'settings' && modalCheck.kpiOpen === false,
    'K host hotkey must be ignored while another modal is visible', failures);
  await pressKey('Escape', 'Escape', 27);
  await sleep(80);

  // Native City button opens the accessible City dashboard before events.
  const cityOpened = await evaluate(`(() => {
    const trigger = document.getElementById('city-trigger');
    trigger.click();
    return true;
  })()`);
  const cityBefore = await waitUntilExpression(`(() => {
    const active = window.sim.panels.active;
    if (!active || active.id !== 'city') return null;
    const panel = window.sim.cityPanel.panel;
    const dialog = panel.dialog;
    const text = dialog.textContent;
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      role: dialog.getAttribute('role'),
      modal: dialog.getAttribute('aria-modal'),
      focusInside: dialog.contains(document.activeElement),
      text,
      ridesUnavailable: /Rides: UNAVAILABLE \\[NO_RIDE_LIFECYCLE_OWNER\\]/.test(text),
      etaUnavailable: /ETA owner: UNAVAILABLE \\[NO_ETA_OWNER\\]/.test(text),
      healthAvailable: /Fleet health: AVAILABLE/.test(text),
      blockedZero: /BLOCKED 0/.test(text),
      noEvent: /No commercial event yet/.test(text),
      structural: document.getElementById('city-summary').getAttribute('data-history-scans') === '0'
        && document.getElementById('city-summary').getAttribute('data-history-rebuilds') === '0'
        && document.getElementById('city-summary').getAttribute('data-copy-issues') === '0',
      forbidden: /-\\s*XP|\\bloss\\b|\\bpenalt|negative\\s+XP/i.test(text),
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(Boolean(cityOpened && cityBefore), 'native City button must open the City dialog', failures);
  if (cityBefore) {
    check(cityBefore.open && cityBefore.paused && cityBefore.role === 'dialog' && cityBefore.modal === 'true'
      && cityBefore.focusInside, 'City dialog must be modal, focused and labelled', failures);
    check(cityBefore.ridesUnavailable, 'City dashboard must report missing ride lifecycle owner as UNAVAILABLE with reason', failures);
    check(cityBefore.etaUnavailable, 'City dashboard must report missing ETA owner as UNAVAILABLE with reason', failures);
    check(cityBefore.healthAvailable && cityBefore.blockedZero,
      'City dashboard must show real fleet health counts and real zero blocked with health owner', failures);
    check(cityBefore.noEvent, 'City dashboard must not invent a comparison before commercial events', failures);
    check(cityBefore.structural, 'City dashboard must report structural zero history scans/rebuilds/XP loss copy', failures);
    check(cityBefore.forbidden === false, 'City dashboard text must not contain forbidden XP copy', failures);
    check(cityBefore.globalAdds.window === 0 && cityBefore.globalAdds.document === 0,
      'opening City dialog must add zero global listeners', failures);
  }
  await pressKey('Escape', 'Escape', 27);
  await sleep(80);
  const cityClosed = await evaluate(`(() => {
    const panel = window.sim.cityPanel.panel;
    const readsBefore = window.sim.cityUi.stats().reads;
    const after = panel.update(20);
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      code: after.code,
      reads: after.reads,
      renders: after.renders,
      readsDelta: window.sim.cityUi.stats().reads - readsBefore,
    };
  })()`);
  check(!cityClosed.open && cityClosed.paused === false && cityClosed.code === 'SKIPPED_CLOSED'
    && cityClosed.reads === 0 && cityClosed.renders === 0 && cityClosed.readsDelta === 0,
  'closed City panel must restore play and stay zero-read/zero-render', failures);

  // Pause the simulation while applying a real quote→settlement→review update.
  const applied = await evaluate(`(() => {
    window.sim.pause(true);
    const economy = window.sim.economy;
    const tick = Math.max(window.sim.data().tick, economy.kpi.tick(), economy.ledger.tick());
    const quote = economy.tariff.quote({
      rideId: 'probe-kpi-r1',
      requestId: 'req-probe-kpi-r1',
      taxiId: 'taxi:probe:1',
      vehicleKind: 'TAXI',
      plannedDistanceM: 2500,
      referenceDurationSeconds: 120,
      tick,
    });
    const settled = economy.ledger.settle({
      rideId: 'probe-kpi-r1',
      state: 'COMPLETED',
      reason: null,
      tick,
      passengerAboard: true,
    });
    const duplicate = economy.ledger.settle({
      rideId: 'probe-kpi-r1',
      state: 'COMPLETED',
      reason: null,
      tick,
      passengerAboard: true,
    });
    const kpiSettlement = economy.kpi.applySettlement({
      rideId: 'probe-kpi-r1',
      tick,
      state: 'COMPLETED',
      revenueMinorUnits: settled.settlement.revenueMinorUnits,
      acceptedTariff: quote.quote && quote.quote.pricingVersion ? {
        pricingVersion: quote.quote.pricingVersion,
        roundingMode: quote.quote.roundingMode,
        plannedDistanceM: quote.quote.plannedDistanceM,
        referenceDurationSeconds: quote.quote.referenceDurationSeconds,
        baseFareMinorUnits: quote.quote.baseFareMinorUnits,
        distanceRateMinorUnitsPerKm: quote.quote.distanceRateMinorUnitsPerKm,
        timeRateMinorUnitsPerMinute: quote.quote.timeRateMinorUnitsPerMinute,
        distanceChargeMinorUnits: quote.quote.distanceChargeMinorUnits,
        timeChargeMinorUnits: quote.quote.timeChargeMinorUnits,
        fareMinorUnits: quote.quote.fareMinorUnits,
        serviceFeeMinorUnits: quote.quote.serviceFeeMinorUnits,
      } : undefined,
    });
    const kpiReview = economy.kpi.applyReview({ rideId: 'probe-kpi-r1', rating: 5, tick });
    economy.lastRide = settled.settlement;
    economy.lastReview = { rideId: 'probe-kpi-r1', comfortPenalty: 0.5 };
    const tickAfter = Math.max(window.sim.data().tick, economy.kpi.tick(), economy.ledger.tick());
    return {
      tick,
      quoteStatus: quote.status,
      settlementStatus: settled.status,
      duplicateStatus: duplicate.status,
      duplicateFlag: duplicate.duplicate === true,
      revenueMinorUnits: settled.settlement.revenueMinorUnits,
      kpiSettlementStatus: kpiSettlement.status,
      kpiReviewStatus: kpiReview.status,
      tickAfter,
    };
  })()`);
  check(applied.quoteStatus === 'QUOTED' && applied.settlementStatus === 'SETTLED'
    && applied.duplicateStatus === 'DUPLICATE' && applied.duplicateFlag === true
    && applied.revenueMinorUnits === 44250 && applied.kpiSettlementStatus === 'ACCEPTED'
    && applied.kpiReviewStatus === 'ACCEPTED',
  `real quote/settlement/review pipeline must accept once and duplicate once: ${JSON.stringify(applied)}`, failures);

  // Resume letting the real loop advance ticks so HUD refresh cadence runs.
  await evaluate(`window.sim.pause(false)`);
  const liveUpdated = await waitUntilExpression(`(() => {
    const hud = document.getElementById('economy-hud');
    const consequence = document.getElementById('city-consequence-hud');
    const text = hud ? hud.textContent : '';
    const consequenceText = consequence ? consequence.textContent : '';
    if (consequence.hidden || !consequenceText) return null;
    if (!text.includes('442.50 SDA')) return null;
    return {
      tick: window.sim.data().tick,
      hudText: text,
      consequenceText,
      consequenceHidden: consequence.hidden,
      consequenceState: consequence.getAttribute('data-state'),
      consequenceMatchesTick: consequence.getAttribute('data-current-day-matches-tick'),
      missionPlan: consequence.getAttribute('data-mission-plan'),
      xpGranted: consequence.getAttribute('data-xp-granted'),
      hudStats: window.sim.economyHud.stats(),
      consequenceStats: window.sim.consequenceHud.stats(),
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`, 20000);
  check(Boolean(liveUpdated), 'live economy HUD and consequence HUD must reflect the real settlement/review event', failures);
  if (liveUpdated) {
    check(liveUpdated.hudText.includes('Simulated day') && liveUpdated.hudText.includes('simulated month')
      && liveUpdated.hudText.includes('5 (ratingSum 5 / reviewCount 1)'),
    'live HUD must show simulated periods and exact rating ratio after event', failures);
    check(liveUpdated.hudText.includes('settle duplicates: 1') && liveUpdated.hudText.includes('probe-kpi-r1'),
      'live HUD must show real duplicate counters and last ride', failures);
    check(liveUpdated.consequenceHidden === false
      && liveUpdated.consequenceState === 'NO_BASELINE'
      && liveUpdated.consequenceMatchesTick === 'true'
      && liveUpdated.missionPlan === 'NONE' && liveUpdated.xpGranted === '0',
    'consequence HUD must show first day NO_BASELINE with mission plan NONE/xpGranted 0', failures);
    check(/first simulated day/i.test(liveUpdated.consequenceText)
      && !/decline/i.test(liveUpdated.consequenceText)
      && /comfort term 0\.5/.test(liveUpdated.consequenceText)
      && !/-\\s*XP|\\bloss\\b|\\bpenalt|negative\\s+XP/i.test(liveUpdated.consequenceText),
    'consequence HUD copy must be truthful, not a decline and free of forbidden XP copy', failures);
    check(liveUpdated.hudStats.listeners === 0 && liveUpdated.hudStats.historyScans === 0
      && liveUpdated.hudStats.ledgerScans === 0
      && liveUpdated.consequenceStats.listeners === 0
      && liveUpdated.consequenceStats.historyRebuilds === 0
      && liveUpdated.consequenceStats.xpLossMessages === 0
      && liveUpdated.consequenceStats.xpWrites === 0,
    'HUD strips must report structural zero listeners/historyScans/historyRebuilds/xpLossMessages/xpWrites', failures);
    check(liveUpdated.globalAdds.window === 0 && liveUpdated.globalAdds.document === 0,
      'HUD updates must add zero global listeners', failures);
  }

  // Reopen KPI via native button and verify real data/projection/partial note.
  const kpiWithData = await evaluate(`(() => {
    document.getElementById('kpi-trigger').click();
    const panel = window.sim.kpiPanel.panel;
    const dialog = panel.dialog;
    const summary = document.getElementById('kpi-summary');
    const monthRows = [...document.querySelectorAll('#kpi-table-months tbody tr')];
    const text = dialog.textContent;
    const firstRow = monthRows[0];
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      summaryText: summary ? summary.textContent : '',
      text,
      monthRows: monthRows.length,
      firstRowText: firstRow ? firstRow.textContent : '',
      projectionState: summary ? summary.getAttribute('data-projection-state') : null,
      realizedState: summary ? summary.getAttribute('data-realized-revenue-state') : null,
      hasProjectionPoint: Boolean(dialog.querySelector('[data-kpi-projection="true"]')),
      forbidden: /-\\s*XP|\\bloss\\b|\\bpenalt|negative\\s+XP/i.test(text),
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(kpiWithData.open && kpiWithData.paused && kpiWithData.realizedState === 'AVAILABLE'
    && kpiWithData.firstRowText.includes('442.50 SDA'),
  'KPI panel must show the real realized revenue after settlement', failures);
  check(kpiWithData.projectionState === 'INSUFFICIENT_DATA' && kpiWithData.text.includes('FEW_RIDES')
    && kpiWithData.text.includes('SHORT_EXPOSURE') && kpiWithData.hasProjectionPoint === false,
  'KPI panel must show projection INSUFFICIENT_DATA reasons and never substitute realized revenue', failures);
  check(/PARTIAL/.test(kpiWithData.summaryText) && /partial/i.test(kpiWithData.summaryText),
    'KPI panel must mark the current simulated month PARTIAL with a note', failures);
  check(kpiWithData.monthRows === 1, 'fresh KPI history must show only elapsed simulated months', failures);
  check(kpiWithData.forbidden === false, 'KPI panel with data must not contain forbidden XP copy', failures);
  await pressKey('Escape', 'Escape', 27);
  await sleep(80);

  // Reopen City after event: consequence state available (first day NO_BASELINE).
  const cityAfter = await evaluate(`(() => {
    document.getElementById('city-trigger').click();
    const panel = window.sim.cityPanel.panel;
    const dialog = panel.dialog;
    const text = dialog.textContent;
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      text,
      consequenceState: dialog.querySelector('[data-city-owner="consequence"]')?.getAttribute('data-consequence-state'),
      currentMatchesTick: dialog.querySelector('[data-city-owner="consequence"]')?.getAttribute('data-current-day-matches-tick'),
      forbidden: /-\\s*XP|\\bloss\\b|\\bpenalt|negative\\s+XP/i.test(text),
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(cityAfter.open && cityAfter.paused && cityAfter.consequenceState === 'NO_BASELINE'
    && cityAfter.currentMatchesTick === 'true',
  'City dashboard must show consequence NO_BASELINE for the first day with data', failures);
  check(cityAfter.text.includes('NO_BASELINE') && cityAfter.text.includes('no comparison invented')
    && !/decline/i.test(cityAfter.text) && cityAfter.forbidden === false,
  'City dashboard consequence text must never present the first day as a decline/forbidden copy', failures);
  await pressKey('Escape', 'Escape', 27);
  await sleep(80);

  const after = await evaluate(`(async () => {
    const beforeFrames = window.sim.data().frames;
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
    const data = window.sim.data();
    return {
      beforeFrames,
      afterFrames: data.frames,
      tick: data.tick,
      paused: window.sim.params.paused,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(after.afterFrames > after.beforeFrames && after.paused === false,
    'live browser game must keep advancing frames after KPI/City UI interaction', failures);
  check(after.globalAdds.window === 0 && after.globalAdds.document === 0,
    'KPI/City/HUD UI flow must add zero global listeners', failures);
  check(errors.length === 0, `browser console must have zero errors: ${errors.slice(0, 3).join(' | ')}`, failures);

  const result = {
    ready,
    initial,
    ignoredEditable,
    opened,
    selector,
    throttle,
    closed,
    modalCheck,
    cityBefore,
    cityClosed,
    applied,
    liveUpdated,
    kpiWithData: kpiWithData ? { ...kpiWithData, text: undefined, summaryText: undefined } : null,
    cityAfter: cityAfter ? { ...cityAfter, text: undefined } : null,
    liveGameAfter: after,
    failures,
    consoleErrors: errors.slice(0, 5),
  };
  console.log('KPI/City UI probe:', JSON.stringify(result, null, 2));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 3).join(' | '));
  if (errors.length) console.error('console errors:', errors.slice(0, 5).join(' | '));

  if (!failures.length && !errors.length) {
    console.log('✓ KPI/City UI browser probe passed');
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
