#!/usr/bin/env node
/**
 * Headless browser probe for PBI 344: accessible persistence dialogs in the
 * real `/?test` composition over IndexedDB (isolated temporary profile DB).
 *
 * Verifies:
 *   - pause menu exposes separate native Save/Load/Export profile/Import
 *     profile rows without duplicating the existing trigger bar; closed panels
 *     do zero reads, add zero window/document listeners and do not block
 *     driving keys;
 *   - save panel shows durable status truth (never SAVED before commit), a real
 *     four-step export job with cooperative cancel and "file ready for
 *     download" wording that never claims a browser disk write
 *     (`claimsBrowserWrite: false`, zero DB writes);
 *   - load panel previews the real summary/previewId, refuses a stale preview
 *     with visible PREVIEW_STALE leaving DB/world unchanged, then a fresh
 *     preview + explicit confirmation atomically replaces live state with a
 *     real outcome (xpDelta, daily count, economic revision, PAUSED_AUTO);
 *   - profile export uses real profile rows/aggregates without raw telemetry
 *     and is visibly distinct from savefile; profile import previews/imports
 *     without auto-activation and does not touch progress/settings/economy;
 *   - explicit activation is a separate confirmed barrier-backed step:
 *     PENDING/TICK_NOT_REACHED then COMMITTED at the tick boundary, persists
 *     activation pointer/epoch and leaves vehicle positions untouched;
 *   - focus enters/traps inside dialogs, Escape closes through the host port
 *     and restores focus; zero console errors.
 *
 *   node tools/probe-persistence-ui.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-persistence-ui.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_PERSISTENCE_PORT || 5244);
const DEBUG_PORT = Number(process.env.PROBE_PERSISTENCE_DEBUG_PORT || 9386);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-persistence-ui-probe-'));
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
  for (let attempt = 0; attempt < 100; attempt += 1) {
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
  const maybeEvaluate = async (expression) => {
    try {
      return await evaluate(expression);
    } catch {
      return null;
    }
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
    await sleep(40);
  };
  const waitUntil = async (expression, label, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await maybeEvaluate(expression);
      if (value) return value;
      await sleep(80);
    }
    return null;
  };
  const clickPauseRow = async (prefix) => evaluate(`(() => {
    const rows = [...document.querySelectorAll('#options button')];
    const button = rows.find((entry) => entry.textContent.trim().toUpperCase().startsWith(${JSON.stringify(prefix.toUpperCase())}));
    if (!button) return null;
    button.focus();
    button.click();
    return { text: button.textContent, type: button.getAttribute('type'), focusedBefore: true };
  })()`);

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: `${BASE}/?test` });

  const ready = await waitUntil(`(() => {
    if (!window.sim || !window.sim.persistenceUi || !window.sim.profileTransfer || !window.sim.panels) return null;
    const data = window.sim.data();
    if (!(data.frames > 2 || (window.sim.params.paused && data.frames >= 1))
      || !document.getElementById('loading').hidden) return null;
    const status = window.sim.checkpoints.status();
    if (!status.boot || status.boot.done !== true) return { waiting: 'boot' };
    if (status.storage.state !== 'READY') return { waiting: status.storage.state || 'storage' };
    return { frames: data.frames, tick: data.tick, paused: window.sim.params.paused, storage: status.storage };
  })()`, 'sim ready', 120000);
  if (!ready || ready.waiting) {
    for (const error of errors.slice(0, 5)) console.error('console:', error);
    throw new Error('Game did not reach a ready first frame with persistence UI handles');
  }
  const failures = [];

  await evaluate(`(() => {
    // Unlock the existing audio host before counting global listener additions.
    for (let i = 0; i < 2; i += 1) {
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyH', key: 'h' }));
      window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyH', key: 'h' }));
    }
    window.__probe = {
      additions: { window: 0, document: 0 },
      origWindowAdd: window.addEventListener.bind(window),
      origDocumentAdd: document.addEventListener.bind(document),
    };
    window.addEventListener = function(...args) { window.__probe.additions.window += 1; return window.__probe.origWindowAdd(...args); };
    document.addEventListener = function(...args) { window.__probe.additions.document += 1; return window.__probe.origDocumentAdd(...args); };
  })()`);

  // 1. Closed dialogs: zero reads, no global listeners, driving keys still work.
  const initial = await evaluate(`(() => {
    const ui = window.sim.persistenceUi;
    const wrappers = [ui.panels.saveGame, ui.panels.loadGame, ui.panels.profileExport, ui.panels.profileImport];
    const closed = wrappers.map((wrapper) => wrapper.refresh(0));
    const hostUpdate = window.sim.panels.update(0);
    return {
      closedCodes: closed.map((entry) => entry.code),
      closedReads: closed.reduce((sum, entry) => sum + entry.reads, 0),
      closedRenders: closed.reduce((sum, entry) => sum + entry.renders, 0),
      hostUpdateCode: hostUpdate.code,
      serviceReads: [ui.savefile.stats().reads, ui.profile.stats().reads],
      triggers: [...document.querySelectorAll('#panel-triggers button')].map((button) => button.textContent),
      visibleLayers: [...document.querySelectorAll('[data-panel-layer]')].filter((layer) => !layer.hidden).map((layer) => layer.getAttribute('data-panel-layer')),
      globalAdds: { ...window.__probe.additions },
      activePanel: window.sim.panels.active ? window.sim.panels.active.id : null,
      paused: window.sim.params.paused,
    };
  })()`);
  check(initial.closedCodes.every((code) => code === 'SKIPPED_CLOSED') && initial.closedReads === 0 && initial.closedRenders === 0,
    `closed persistence panels must return SKIPPED_CLOSED with zero reads/renders: ${initial.closedCodes.join(',')}`, failures);
  check(initial.hostUpdateCode === 'SKIPPED_CLOSED', 'closed panel host update must be SKIPPED_CLOSED', failures);
  check(initial.serviceReads[0] === 0 && initial.serviceReads[1] === 0, 'closed panels must not call service reads', failures);
  check(initial.visibleLayers.length === 0 && initial.activePanel === null && initial.paused === false,
    'closed persistence dialogs must not be visible or block play', failures);
  check(initial.triggers.length === 4 && !initial.triggers.some((label) => /Save|Load|Export|Import/i.test(label)),
    `existing trigger bar must stay without duplicate persistence actions: ${initial.triggers.join(',')}`, failures);
  check(initial.globalAdds.window === 0 && initial.globalAdds.document === 0,
    'closed persistence panels must add zero global listeners', failures);

  await key('keyDown', 'KeyW', 'w', 87);
  const drivingClosed = await maybeEvaluate(`({ keyW: window.sim.keys.has('KeyW'), activePanel: window.sim.panels.active ? window.sim.panels.active.id : null })`);
  await key('keyUp', 'KeyW', 'w', 87);
  check(drivingClosed && drivingClosed.keyW === true && drivingClosed.activePanel === null,
    'driving keys must work while persistence dialogs are closed', failures);

  // 2. Real pause menu rows + native openings.
  await pressKey('Escape', 'Escape', 27);
  const pauseMenu = await waitUntil(`(() => {
    const pause = document.getElementById('pause');
    if (pause.hidden) return null;
    const rows = [...document.querySelectorAll('#options button')].map((button) => ({
      text: button.textContent.trim(),
      type: button.getAttribute('type'),
    }));
    const names = rows.map((row) => row.text);
    const wanted = ['SAVE GAME TO FILE', 'LOAD GAME FROM FILE', 'EXPORT PROFILE', 'IMPORT PROFILE'];
    return wanted.every((name) => names.some((text) => text.startsWith(name))) ? { rows, names } : null;
  })()`, 'pause menu rows', 4000);
  check(Boolean(pauseMenu), 'pause menu must expose separate native Save game to file / Load game from file / Export profile / Import profile rows', failures);
  if (pauseMenu) {
    for (const wanted of ['SAVE GAME TO FILE', 'LOAD GAME FROM FILE', 'EXPORT PROFILE', 'IMPORT PROFILE']) {
      check(pauseMenu.rows.filter((row) => row.text.startsWith(wanted)).length === 1 && pauseMenu.rows.find((row) => row.text.startsWith(wanted)).type === 'button',
        `pause row "${wanted}" must exist once as a native type=button`, failures);
    }
  }

  // 3. Seed real state while paused, then Save panel: accessibility, focus trap, cancel/export wording.
  const seeded = await evaluate(`(async () => {
    const sim = window.sim;
    sim.pause(true);
    const tick = sim.data().tick;
    const progress = sim.missions.progress;
    const credit = progress.creditDaily({
      instanceId: 'probe-ui-save-seed-1',
      kind: 'XP',
      status: 'GRANTED',
      amountMicroXp: 50000000,
      tick,
    });
    const remap = await sim.settings.remap('TAKE_MANUAL', 'F6');
    const quote = sim.economy.tariff.quote({
      rideId: 'probe-ui-save-ride-1',
      requestId: 'probe-ui-save-request-1',
      taxiId: 'taxi:1',
      vehicleKind: 'TAXI',
      plannedDistanceM: 2500,
      referenceDurationSeconds: 120,
      tick,
    });
    let settled = null;
    if (quote && quote.status === 'QUOTED') {
      settled = sim.economy.ledger.settle({
        rideId: 'probe-ui-save-ride-1',
        state: 'COMPLETED',
        reason: null,
        tick,
        passengerAboard: true,
      });
    }
    sim.resetAt({ x: 12, z: 24, yaw: 0.45 });
    return {
      tick,
      credit: credit.ok === true && credit.credited === true,
      remap: remap.ok === true && remap.changed === true,
      quote: quote ? quote.status : null,
      settled: settled ? settled.status : null,
      xpBalance: progress.snapshot().xpBalance,
      hero: { x: sim.state.x, z: sim.state.z, yaw: sim.state.yaw },
      settingsBinding: sim.settings.snapshot().controlPreferences.bindings.TAKE_MANUAL,
      liveSettlements: sim.economy.ledger.snapshot().settlements.length,
    };
  })()`);
  check(seeded.credit && seeded.remap && seeded.quote === 'QUOTED' && seeded.settled === 'SETTLED',
    'seeding real progress/settings/economy before savefile export must succeed', failures);
  check(seeded.xpBalance === 50000000 && seeded.settingsBinding === 'F6' && seeded.liveSettlements === 1,
    'seeded live state must reflect XP/settings/settlement', failures);
  await evaluate(`window.sim.hud.panel()`);

  const saveRow = await clickPauseRow('SAVE GAME TO FILE');
  check(Boolean(saveRow) && saveRow.type === 'button', 'native pause row must open Save game to file', failures);
  const saveOpened = await waitUntil(`(() => {
    const panel = window.sim.persistenceUi.panels.saveGame.panel;
    if (!panel.isOpen) return null;
    const dialog = panel.dialog;
    return {
      panelId: panel.id,
      paused: window.sim.params.paused,
      role: dialog.getAttribute('role'),
      modal: dialog.getAttribute('aria-modal'),
      labelledby: dialog.getAttribute('aria-labelledby'),
      describedby: dialog.getAttribute('aria-describedby'),
      focusInside: dialog.contains(document.activeElement),
      allNative: [...dialog.querySelectorAll('button')].every((button) => button.getAttribute('type') === 'button'),
      durableLabel: document.getElementById('save-durable-status').getAttribute('data-label'),
      durableClaimsSaved: document.getElementById('save-durable-status').getAttribute('data-claims-saved'),
      triggerExpanded: window.sim.persistenceUi.panels.saveGame.panel.trigger,
    };
  })()`, 'save panel open', 4000);
  check(Boolean(saveOpened) && saveOpened.panelId === 'save-game' && saveOpened.paused === true,
    'Save game panel must open through the native pause row as modal paused host', failures);
  if (saveOpened) {
    check(saveOpened.role === 'dialog' && saveOpened.modal === 'true'
      && Boolean(saveOpened.labelledby) && Boolean(saveOpened.describedby),
    'Save dialog must be role=dialog aria-modal labelled/described', failures);
    check(saveOpened.focusInside === true, 'focus must enter the Save dialog', failures);
    check(saveOpened.allNative === true, 'all Save dialog buttons must be native type=button', failures);
    check(saveOpened.durableLabel !== 'SAVED' && saveOpened.durableClaimsSaved === 'false',
      `durable save status before commit must not claim SAVED: ${saveOpened.durableLabel}/${saveOpened.durableClaimsSaved}`, failures);
  }

  await pressKey('Tab', 'Tab', 9);
  const focusAfterTab = await evaluate(`(() => {
    const panel = window.sim.persistenceUi.panels.saveGame.panel;
    return { inside: panel.dialog.contains(document.activeElement), id: document.activeElement ? document.activeElement.id : null };
  })()`);
  await pressKey('Tab', 'Tab', 9, 8);
  const focusAfterShiftTab = await evaluate(`(() => {
    const panel = window.sim.persistenceUi.panels.saveGame.panel;
    return { inside: panel.dialog.contains(document.activeElement), id: document.activeElement ? document.activeElement.id : null };
  })()`);
  check(focusAfterTab.inside === true && focusAfterShiftTab.inside === true,
    'Tab/Shift+Tab must stay trapped inside the Save dialog', failures);

  const dbDigestExpr = `(async () => {
    const stores = ['meta', 'profiles', 'profileActivations', 'segments', 'scenarios', 'progress', 'settings', 'checkpoints'];
    const out = {};
    for (const store of stores) {
      try { out[store] = await window.sim.persistence.getAll(store); } catch { out[store] = []; }
    }
    return window.sim.savefile.savefileDigest(out);
  })()`;

  // Cancel cooperative export immediately after start.
  const cancelAttempt = await evaluate(`(() => {
    const start = document.getElementById('save-game-start');
    if (!start) return { started: false };
    start.click();
    const cancel = document.getElementById('save-game-cancel');
    const hadCancel = Boolean(cancel);
    if (cancel) cancel.click();
    return { started: true, hadCancel };
  })()`);
  check(cancelAttempt.started === true && cancelAttempt.hadCancel === true, 'starting export must show a native Cancel export button while running', failures);
  const cancelledState = await waitUntil(`(() => {
    const read = window.sim.persistenceUi.savefile.read();
    if (read.exportJob.status !== 'CANCELLED') return null;
    const error = document.getElementById('save-game-error');
    return { job: read.exportJob, errorRole: error ? error.getAttribute('role') : null, errorCode: error ? error.getAttribute('data-error-code') : null, errorText: error ? error.textContent : '' };
  })()`, 'export cancelled', 8000);
  check(Boolean(cancelledState) && cancelledState.job.status === 'CANCELLED' && cancelledState.errorCode === 'CANCELLED'
    && cancelledState.errorRole === 'alert' && /CANCELLED/.test(cancelledState.errorText),
  'cancelling export between phases must show a real CANCELLED error alert without hiding failure', failures);

  // Start export and await FILE_READY wording.
  const beforeExport = await evaluate(dbDigestExpr);
  await evaluate(`document.getElementById('save-game-start').click()`);
  const exportDone = await waitUntil(`(() => {
    const read = window.sim.persistenceUi.savefile.read();
    if (read.exportJob.status !== 'FILE_READY') return null;
    const box = document.getElementById('save-game-result');
    const progress = document.getElementById('save-game-progress');
    return {
      job: read.exportJob,
      result: read.exportResult,
      boxText: box ? box.textContent : null,
      boxClaims: box ? box.getAttribute('data-claims-browser-write') : null,
      boxReady: box ? box.getAttribute('data-file-ready') : null,
      progressStep: progress ? progress.getAttribute('data-step') : null,
      progressFraction: progress ? progress.getAttribute('data-fraction') : null,
      text: window.sim.persistenceUi.savefile.getExportText(),
      documentFormat: window.sim.persistenceUi.getExportDocument() ? window.sim.persistenceUi.getExportDocument().format : null,
    };
  })()`, 'export ready', 15000);
  const afterExport = await evaluate(dbDigestExpr);
  check(Boolean(exportDone), 'savefile export via UI must reach FILE_READY', failures);
  if (exportDone) {
    check(JSON.stringify(exportDone.job.events.map((event) => event.step)) === JSON.stringify(['CAPTURE', 'ASSEMBLE', 'CHECKSUM', 'READY']),
      'export job must report real CAPTURE/ASSEMBLE/CHECKSUM/READY steps', failures);
    check(JSON.stringify(exportDone.job.events.map((event) => event.fraction)) === JSON.stringify([0.25, 0.5, 0.75, 1]),
      'export fraction must be 0..1 across phases', failures);
    check(exportDone.job.claimsBrowserWrite === false && exportDone.result.claimsBrowserWrite === false && exportDone.boxClaims === 'false' && exportDone.boxReady === 'true',
      'export UI must keep claimsBrowserWrite false and file-ready state', failures);
    check(/File ready for download/.test(exportDone.boxText || '') && /cannot confirm the file reached disk/.test(exportDone.boxText || '')
      && !/saved to disk/i.test(exportDone.boxText || ''),
    'export wording must say file ready for download without claiming a browser disk write', failures);
    check(exportDone.progressStep === 'READY' && exportDone.progressFraction === '1', 'export progress must finish at READY fraction 1', failures);
    check(typeof exportDone.text === 'string' && exportDone.documentFormat === 'self-driving-academy-save' && JSON.parse(exportDone.text).format === 'self-driving-academy-save',
      'export document handle must expose the real canonical savefile text', failures);
    check(beforeExport === afterExport, 'savefile export must not write the database', failures);
  }

  // Escape closes through host port and restores focus/pause state.
  await pressKey('Escape', 'Escape', 27);
  const saveClosed = await waitUntil(`(() => {
    const panel = window.sim.persistenceUi.panels.saveGame.panel;
    if (panel.isOpen) return null;
    const active = document.activeElement;
    return {
      open: panel.isOpen,
      layerHidden: panel.layer.hidden,
      paused: window.sim.params.paused,
      focusId: active ? (active.id || active.tagName) : null,
      pauseVisible: !document.getElementById('pause').hidden,
      updateCode: window.sim.panels.update(0).code,
    };
  })()`, 'save panel closed', 4000);
  const saveClosedFocusOk = Boolean(saveClosed)
    && ['gl', 'gpu'].includes(String(saveClosed.focusId || '').toLowerCase())
    && saveClosed.paused === true;
  check(Boolean(saveClosed) && saveClosed.open === false && saveClosed.layerHidden === true && saveClosed.paused === true
    && saveClosedFocusOk,
  'Escape must close Save dialog through host port, restore pause and focus to a visible control', failures);
  check(Boolean(saveClosed) && saveClosed.updateCode === 'SKIPPED_CLOSED' && saveClosed.pauseVisible === true,
    'closing Save dialog must restore pause menu and closed zero-work state', failures);

  // 4. Load preview/stale refusal/confirm import over the exported seeded state.
  const seededText = exportDone?.text || '';

  await evaluate(`window.sim.hud.panel()`);
  const loadRow = await clickPauseRow('LOAD GAME FROM FILE');
  check(Boolean(loadRow), 'native pause row must open Load game from file', failures);
  const loadOpened = await waitUntil(`(() => {
    const panel = window.sim.persistenceUi.panels.loadGame.panel;
    return panel.isOpen ? { id: panel.id, role: panel.dialog.getAttribute('role'), focusInside: panel.dialog.contains(document.activeElement), paused: window.sim.params.paused } : null;
  })()`, 'load panel open', 4000);
  check(Boolean(loadOpened) && loadOpened.id === 'load-game' && loadOpened.role === 'dialog' && loadOpened.focusInside === true && loadOpened.paused === true,
    'Load dialog must open accessibly with focus inside and modal pause', failures);

  const previewed = await evaluate(`(() => {
    const area = document.getElementById('load-game-text');
    area.value = ${JSON.stringify(seededText)};
    area.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('load-game-preview-button').click();
    const box = document.getElementById('load-game-preview');
    if (!box) return null;
    const text = box.textContent;
    return {
      previewId: box.getAttribute('data-preview-id'),
      summaryText: text,
      writes: window.sim.persistenceUi.savefile.read().preview.writes,
    };
  })()`);
  check(Boolean(previewed) && /^[0-9a-f]{64}$/.test(previewed.previewId || '') && previewed.writes === 0,
    'preview must render exact previewId with zero writes', failures);
  if (previewed) {
    for (const pattern of [/Sessions:/, /XP\/level:/, /Daily:/, /Company:/, /KPI:/, /Profile:/, /Scenarios:/, /Decor:/, /Replays:/, /Checksum:/, /Sizes:/, /Would replace current state:/, /replacement, not an XP penalty/i]) {
      check(pattern.test(previewed.summaryText), `preview must show ${pattern}`, failures);
    }
  }

  // Mutate live state after preview -> stale confirmation must be refused with PREVIEW_STALE, DB/world unchanged.
  const staleFailure = await evaluate(`(() => {
    const sim = window.sim;
    const tick = sim.data().tick;
    const extra = sim.missions.progress.creditDaily({
      instanceId: 'probe-ui-save-stale-extra',
      kind: 'XP',
      status: 'GRANTED',
      amountMicroXp: 10000000,
      tick,
    });
    sim.resetAt({ x: -55, z: 44, yaw: -1.2 });
    document.getElementById('load-game-arm').click();
    const confirmGroup = document.getElementById('load-game-confirm-group');
    const armed = confirmGroup && confirmGroup.hidden === false;
    document.getElementById('load-game-confirm').click();
    return { armed, extraOk: extra.ok === true && extra.credited === true, xpWithExtra: sim.missions.progress.snapshot().xpBalance, hero: { x: sim.state.x, z: sim.state.z, yaw: sim.state.yaw } };
  })()`);
  const beforeStaleDb = await evaluate(dbDigestExpr);
  const staleResult = await waitUntil(`(() => {
    const error = document.getElementById('load-game-error');
    if (!error) return null;
    const read = window.sim.persistenceUi.savefile.read();
    return {
      errorRole: error.getAttribute('role'),
      errorCode: error.getAttribute('data-error-code'),
      errorText: error.textContent,
      importError: read.importError,
      importResult: read.importResult,
      xpBalance: window.sim.missions.progress.snapshot().xpBalance,
      hero: { x: window.sim.state.x, z: window.sim.state.z, yaw: window.sim.state.yaw },
      previewCleared: read.preview === null,
    };
  })()`, 'stale preview refusal', 8000);
  const afterStaleDb = await evaluate(dbDigestExpr);
  check(staleFailure.armed === true && staleFailure.extraOk === true && staleFailure.xpWithExtra === 60000000,
    'live mutation after preview must apply before stale confirmation', failures);
  check(Boolean(staleResult) && staleResult.importError && staleResult.importError.code === 'PREVIEW_STALE'
    && staleResult.errorRole === 'alert' && staleResult.errorCode === 'PREVIEW_STALE' && /PREVIEW_STALE/.test(staleResult.errorText),
  'stale confirmation must show real PREVIEW_STALE alert', failures);
  check(staleResult && staleResult.importResult === null && staleResult.previewCleared === true,
    'stale refusal must discard import result and stale preview', failures);
  check(beforeStaleDb === afterStaleDb, 'stale preview refusal must leave database byte-identical', failures);
  check(staleResult && staleResult.xpBalance === 60000000 && Math.abs(staleResult.hero.x + 55) < 1e-6,
    'stale preview refusal must leave current live world unchanged', failures);

  // Fresh preview + explicit replace confirmation -> atomic import outcome.
  const confirmed = await evaluate(`(() => {
    document.getElementById('load-game-preview-button').click();
    const box = document.getElementById('load-game-preview');
    const freshId = box ? box.getAttribute('data-preview-id') : null;
    const arm = document.getElementById('load-game-arm');
    const armEnabled = arm && !arm.disabled;
    if (armEnabled) arm.click();
    const group = document.getElementById('load-game-confirm-group');
    const confirmButton = document.getElementById('load-game-confirm');
    const confirmText = group ? group.textContent : '';
    if (confirmButton) confirmButton.click();
    return { freshId, differentPreview: freshId && freshId !== ${JSON.stringify(previewed?.previewId || null)}, armEnabled, confirmText };
  })()`);
  const importOutcome = await waitUntil(`(() => {
    const box = document.getElementById('load-game-result');
    if (!box) return null;
    return {
      ok: box.getAttribute('data-ok'),
      status: box.getAttribute('data-status'),
      xpDelta: box.getAttribute('data-xp-delta'),
      dailyCount: box.getAttribute('data-daily-count'),
      economicRevision: box.getAttribute('data-economic-revision'),
      launch: box.getAttribute('data-launch'),
      reloadScheduled: box.getAttribute('data-reload-scheduled'),
      text: box.textContent,
      xpBalance: window.sim.missions.progress.snapshot().xpBalance,
      hero: { x: window.sim.state.x, z: window.sim.state.z, yaw: window.sim.state.yaw },
      paused: window.sim.params.paused,
      controls: { ...window.sim.controls },
      keyCount: window.sim.keys.size,
      modes: window.sim.modes.listVehicles().map((entry) => entry.mode),
      seat: window.sim.modes.seat,
    };
  })()`, 'savefile import outcome', 12000);
  check(confirmed.differentPreview === true && confirmed.armEnabled === true && /replaces current progress/i.test(confirmed.confirmText || '') && /not an XP penalty/i.test(confirmed.confirmText || ''),
    'fresh preview must require explicit replacement confirmation distinct from XP penalty', failures);
  check(Boolean(importOutcome) && importOutcome.ok === 'true' && importOutcome.status === 'IMPORTED',
    'confirmed savefile import must render real IMPORTED outcome', failures);
  if (importOutcome) {
    check(importOutcome.xpDelta === String(seeded.xpBalance), `import outcome xpDelta must be real: ${importOutcome.xpDelta} vs ${seeded.xpBalance}`, failures);
    check(typeof importOutcome.economicRevision === 'string' && importOutcome.economicRevision.length > 0, 'import outcome must show real economic revision', failures);
    check(importOutcome.launch === 'PAUSED_AUTO' && importOutcome.paused === true && importOutcome.controls.gas === 0 && importOutcome.controls.brake === 0
      && importOutcome.controls.turn === 0 && importOutcome.controls.handbrake === 0 && importOutcome.keyCount === 0,
    'post-import launch must be PAUSED_AUTO with released input', failures);
    check(importOutcome.modes.every((mode) => mode === 'AUTO') && importOutcome.seat === null,
      'post-import modes must be AUTO with no player seat', failures);
    check(importOutcome.xpBalance === seeded.xpBalance && Math.abs(importOutcome.hero.x - seeded.hero.x) < 1e-6
      && Math.abs(importOutcome.hero.z - seeded.hero.z) < 1e-6 && Math.abs(importOutcome.hero.yaw - seeded.hero.yaw) < 1e-6,
    'confirmed import must replace live XP/hero state with exported state', failures);
    check(/IMPORTED/.test(importOutcome.text || '') && /xpDelta/.test(importOutcome.text || '') && /PAUSED_AUTO/.test(importOutcome.text || ''),
      'import DOM result must show outcome fields', failures);
  }
  await pressKey('Escape', 'Escape', 27);
  await waitUntil(`window.sim.persistenceUi.panels.loadGame.panel.isOpen === false`, 'load panel closed', 3000);

  // 5. Create two real profile versions through the live learning/profile UI service
  //    (both synced to live fleet actors), leaving a third target for explicit activation.
  const tuned = await evaluate(`(() => {
    const sim = window.sim;
    const initialBase = sim.learning.barrier.getState().baseVersionId;
    const created = [];
    for (const value of [2, 3]) {
      const before = sim.learning.barrier.getState();
      const staged = sim.learning.service.stageManualValue({ key: 'speed_delta_urban', value });
      if (!staged || staged.ok !== true) return { error: 'STAGE_FAILED', value, detail: staged };
      const applied = sim.learning.service.applyManualTuning({ tick: sim.data().tick });
      if (!applied || applied.ok !== true) return { error: 'APPLY_FAILED', value, detail: applied, stage: staged.code || staged.status };
      let guard = 0;
      let committed = false;
      while (guard < 12) {
        sim.advance(1 / 120);
        guard += 1;
        const state = sim.learning.barrier.getState();
        if (!committed && (state.baseVersionId !== before.baseVersionId || state.activeVersionId !== before.activeVersionId)) {
          committed = true;
          continue;
        }
        if (committed) {
          const appliedTarget = sim.fleetActors.profileActivation.getLastAppliedTarget();
          if (appliedTarget && appliedTarget.versionId === state.activeVersionId) break;
        }
      }
      const after = sim.learning.barrier.getState();
      if (after.activeVersionId === before.activeVersionId) return { error: 'VERSION_NOT_COMMITTED', value, after };
      created.push(after.activeVersionId);
    }
    const state = sim.learning.barrier.getState();
    const versions = sim.learning.store.listVersions('profile-academy-local').map((version) => version.versionId);
    const appliedResult = sim.learning.service.getLastProfileResult();
    const fleetApplied = sim.fleetActors.profileActivation.getLastAppliedTarget();
    return {
      baseVersionId: initialBase,
      firstVersionId: created[0] || null,
      activeVersionId: state.activeVersionId,
      baseNow: state.baseVersionId,
      learningEpoch: state.learningEpoch,
      versions,
      versionCount: versions.length,
      fleetAppliedVersionId: fleetApplied ? fleetApplied.versionId : null,
      appliedCode: appliedResult ? (appliedResult.code || appliedResult.status) : null,
    };
  })()`);
  check(Boolean(tuned) && !tuned.error && tuned.versionCount >= 3 && tuned.baseNow === tuned.activeVersionId
    && tuned.firstVersionId && tuned.firstVersionId !== tuned.activeVersionId
    && tuned.fleetAppliedVersionId === tuned.activeVersionId,
  `manual tuning must create two real live profile versions synced to fleet actors before profile transfer: ${JSON.stringify(tuned)}`, failures);
  const profileBaseId = tuned?.baseVersionId || 'profile-academy-local-v1';
  const profileTargetId = tuned?.firstVersionId || profileBaseId;

  await evaluate(`window.sim.pause(true); window.sim.hud.panel();`);
  const worldBeforeProfile = await evaluate(`(() => {
    const sim = window.sim;
    const fingerprint = sim.savefile.savefileDigest({
      progress: sim.missions.progress.snapshot(),
      settings: sim.settings.snapshot(),
      economy: {
        clock: sim.economy.clock.snapshot(),
        tariff: sim.economy.tariff.snapshot(),
        ledger: sim.economy.ledger.snapshot(),
        reviews: sim.economy.reviews.snapshot(),
        kpi: sim.economy.kpi.snapshot(),
        company: sim.economy.companyFinance.snapshot(),
      },
    });
    return {
      fingerprint,
      hero: { x: sim.state.x, z: sim.state.z, yaw: sim.state.yaw },
      fleet: sim.fleetActors.list().map((actor) => ({ id: actor.vehicleId, x: actor.x, z: actor.z, yaw: actor.yaw, version: actor.appliedProfileVersion })),
    };
  })()`);

  // 6. Profile export panel: distinct from savefile, aggregates/no raw telemetry.
  const exportRow = await clickPauseRow('EXPORT PROFILE');
  check(Boolean(exportRow), 'native pause row must open Export profile', failures);
  const profileExportOpened = await waitUntil(`(() => {
    const panel = window.sim.persistenceUi.panels.profileExport.panel;
    return panel.isOpen ? {
      id: panel.id,
      role: panel.dialog.getAttribute('role'),
      focusInside: panel.dialog.contains(document.activeElement),
      distinctText: document.getElementById('profile-export-distinct') ? document.getElementById('profile-export-distinct').textContent : '',
    } : null;
  })()`, 'profile export open', 4000);
  check(Boolean(profileExportOpened) && profileExportOpened.id === 'profile-export' && profileExportOpened.role === 'dialog'
    && profileExportOpened.focusInside === true && /NOT a game save/i.test(profileExportOpened.distinctText)
    && /no raw telemetry/i.test(profileExportOpened.distinctText),
  'Export profile dialog must be accessible, open from pause row and visibly distinct from game save', failures);
  await evaluate(`document.getElementById('profile-export-start').click()`);
  const profileExported = await waitUntil(`(() => {
    const read = window.sim.persistenceUi.profile.read();
    if (read.exportJob.status === 'FAILED') return { failed: read.exportError };
    if (read.exportJob.status !== 'READY' || !read.exportResult) return null;
    const box = document.getElementById('profile-export-result');
    return {
      result: read.exportResult,
      boxAttrs: box ? {
        profileId: box.getAttribute('data-profile-id'),
        telemetryIncluded: box.getAttribute('data-telemetry-included'),
        rawEventCount: box.getAttribute('data-raw-event-count'),
        rawTelemetryIncluded: box.getAttribute('data-raw-telemetry-included'),
        versions: box.getAttribute('data-versions'),
        distinct: box.getAttribute('data-distinct-from-savefile'),
      } : null,
      boxText: box ? box.textContent : '',
      text: window.sim.persistenceUi.profile.getExportText(),
    };
  })()`, 'profile export ready', 15000);
  check(Boolean(profileExported) && !profileExported.failed && Boolean(profileExported.result),
    `profile export must succeed: ${JSON.stringify(profileExported?.failed || null)}`, failures);
  let profileText = '';
  if (profileExported && !profileExported.failed) {
    profileText = profileExported.text || '';
    const parsed = profileText ? JSON.parse(profileText) : null;
    check(parsed && parsed.format === 'self-driving-academy-profile-export', 'profile export must produce the real profile export document', failures);
    check(profileExported.result.telemetry.included === false && profileExported.result.telemetry.rawEventCount === 0
      && profileExported.result.rawTelemetryIncluded === false && parsed?.telemetry?.included === false && parsed?.telemetry?.events?.length === 0,
    'default profile export must include aggregates and no raw telemetry', failures);
    check(profileExported.boxAttrs && profileExported.boxAttrs.telemetryIncluded === 'false' && profileExported.boxAttrs.rawEventCount === '0'
      && profileExported.boxAttrs.rawTelemetryIncluded === 'false' && profileExported.boxAttrs.distinct === 'true',
    'profile export DOM must show reference-only telemetry and distinct-from-savefile', failures);
    check(profileExported.result.counts.versions >= 2 && parsed?.profile?.versions?.length >= 2 && profileExported.result.aggregates.indicatorsCount > 0,
      'profile export must use real profile versions/aggregates', failures);
  }
  await pressKey('Escape', 'Escape', 27);
  await waitUntil(`window.sim.persistenceUi.panels.profileExport.panel.isOpen === false`, 'profile export closed', 3000);
  await evaluate(`window.sim.pause(true); window.sim.hud.panel();`);

  // 7. Profile import panel: invalid preview error, preview/confirm no auto-activation.
  const importRow = await clickPauseRow('IMPORT PROFILE');
  check(Boolean(importRow), 'native pause row must open Import profile', failures);
  const profileImportOpened = await waitUntil(`(() => {
    const panel = window.sim.persistenceUi.panels.profileImport.panel;
    return panel.isOpen ? {
      id: panel.id,
      role: panel.dialog.getAttribute('role'),
      focusInside: panel.dialog.contains(document.activeElement),
      distinctText: document.getElementById('profile-import-distinct') ? document.getElementById('profile-import-distinct').textContent : '',
    } : null;
  })()`, 'profile import open', 4000);
  check(Boolean(profileImportOpened) && profileImportOpened.id === 'profile-import' && profileImportOpened.role === 'dialog'
    && profileImportOpened.focusInside === true && /does NOT change progress, settings, economy or XP/i.test(profileImportOpened.distinctText),
  'Import profile dialog must be accessible and state no progress/settings/economy change', failures);

  const profileInvalidPreview = await evaluate(`(() => {
    const area = document.getElementById('profile-import-text');
    area.value = '{"bad":true}';
    area.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('profile-import-preview-button').click();
    const error = document.getElementById('profile-import-preview-error');
    return error ? { role: error.getAttribute('role'), code: error.getAttribute('data-error-code'), text: error.textContent } : null;
  })()`);
  check(Boolean(profileInvalidPreview) && profileInvalidPreview.role === 'alert'
    && /MISSING_FIELD|INVALID_PROFILE/.test(profileInvalidPreview.code || '') && /MISSING_FIELD|INVALID_PROFILE/.test(profileInvalidPreview.text || ''),
  'invalid profile preview must show the real closed code in an alert', failures);

  const profilePreview = await evaluate(`(() => {
    const area = document.getElementById('profile-import-text');
    area.value = ${JSON.stringify(profileText)};
    area.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('profile-import-preview-button').click();
    const box = document.getElementById('profile-import-preview');
    if (!box) return null;
    return {
      profileId: box.getAttribute('data-profile-id'),
      activeVersion: box.getAttribute('data-active-version'),
      versions: box.getAttribute('data-versions'),
      rawTelemetry: box.getAttribute('data-raw-telemetry'),
      reservedNull: box.getAttribute('data-reserved-null'),
      text: box.textContent,
    };
  })()`);
  check(Boolean(profilePreview) && profilePreview.profileId === 'profile-academy-local' && Number(profilePreview.versions) >= 2
    && profilePreview.rawTelemetry === 'false' && profilePreview.reservedNull === 'true'
    && /without activating/i.test(profilePreview.text) && /NOT change progress, settings, economy/i.test(profilePreview.text),
  'profile import preview must show real versions/aggregates and no-activation/no-progress-change warning', failures);

  const importBeforeConfirm = await evaluate(`(async () => {
    const sim = window.sim;
    const before = await sim.profileTransfer.store.readActivation('profile-academy-local');
    document.getElementById('profile-import-arm').click();
    const group = document.getElementById('profile-import-confirm-group');
    const confirmText = group ? group.textContent : '';
    document.getElementById('profile-import-confirm').click();
    return {
      hadActivation: before.found === true,
      beforeRowDigest: before.found ? window.sim.savefile.savefileDigest(before.activation) : null,
      beforeActiveVersion: before.found ? before.activation.activeVersionId : null,
      beforeSequence: before.found ? before.activation.sequence : null,
      beforeEpoch: before.found ? before.activation.learningEpoch : null,
      confirmText,
      armedVisible: group ? group.hidden === false : false,
    };
  })()`);
  check(importBeforeConfirm.armedVisible === true && /does NOT activate/i.test(importBeforeConfirm.confirmText || '')
    && /does NOT change progress, settings, economy or XP/i.test(importBeforeConfirm.confirmText || ''),
  'profile import must require explicit confirmation stating no activation and no progress/settings/economy change', failures);
  const profileImported = await waitUntil(`(() => {
    const box = document.getElementById('profile-import-result');
    if (!box) return null;
    return {
      ok: box.getAttribute('data-ok'),
      status: box.getAttribute('data-status'),
      activated: box.getAttribute('data-activated'),
      activation: box.getAttribute('data-activation'),
      persisted: box.getAttribute('data-persisted'),
      text: box.textContent,
      activationAfter: window.sim.profileTransfer.store ? null : null,
    };
  })()`, 'profile imported', 12000);
  const activationAfterImport = await evaluate(`window.sim.profileTransfer.store.readActivation('profile-academy-local').then((read) => ({
    found: read.found === true,
    rowDigest: read.found ? window.sim.savefile.savefileDigest(read.activation) : null,
    activation: read.activation ? { activeVersionId: read.activation.activeVersionId, sequence: read.activation.sequence, learningEpoch: read.activation.learningEpoch } : null,
  }))`);
  check(Boolean(profileImported) && profileImported.ok === 'true' && profileImported.status === 'IMPORTED'
    && profileImported.activated === 'false' && profileImported.activation === 'null'
    && /activated=false/.test(profileImported.text) && /activation=null/.test(profileImported.text),
  'profile import outcome must show activated=false / activation=null', failures);
  check(activationAfterImport.found === importBeforeConfirm.hadActivation
    && activationAfterImport.rowDigest === importBeforeConfirm.beforeRowDigest,
  'profile import must never auto-activate or modify the activation pointer', failures);
  check(Boolean(profileImported) && /Import never auto-activates/i.test(profileImported.text), 'profile import DOM must state no auto-activation', failures);
  const worldAfterImport = await evaluate(`(() => {
    const sim = window.sim;
    return sim.savefile.savefileDigest({
      progress: sim.missions.progress.snapshot(),
      settings: sim.settings.snapshot(),
      economy: {
        clock: sim.economy.clock.snapshot(),
        tariff: sim.economy.tariff.snapshot(),
        ledger: sim.economy.ledger.snapshot(),
        reviews: sim.economy.reviews.snapshot(),
        kpi: sim.economy.kpi.snapshot(),
        company: sim.economy.companyFinance.snapshot(),
      },
    });
  })()`);
  check(worldAfterImport === worldBeforeProfile.fingerprint, 'profile import must not change progress/settings/economy', failures);

  // 8. Explicit activation of the first derived version (differs from live active v3 and durable
  //    savefile-imported activation v1, so the barrier and store can commit a real new activation).
  const activationRowBeforePending = await evaluate(`window.sim.profileTransfer.store.readActivation('profile-academy-local').then((read) => ({
    found: read.found === true,
    digest: read.found ? window.sim.savefile.savefileDigest(read.activation) : null,
    activeVersionId: read.found ? read.activation.activeVersionId : null,
    sequence: read.found ? read.activation.sequence : null,
    learningEpoch: read.found ? read.activation.learningEpoch : null,
  }))`);
  const activationBefore = await evaluate(`(() => {
    const versionId = ${JSON.stringify(profileTargetId)};
    const row = document.querySelector('[data-profile-activation-action="arm"][data-version-id="' + versionId + '"]');
    if (!row) return { rowFound: false, available: [...document.querySelectorAll('[data-profile-activation-action="arm"]')].map((b) => b.getAttribute('data-version-id')) };
    row.click();
    const safe = versionId.replace(/[^A-Za-z0-9_-]/g, '_');
    const group = document.getElementById('profile-activation-confirm-group-' + safe);
    const confirmText = group ? group.textContent : '';
    const confirm = document.getElementById('profile-activation-confirm-' + safe);
    const armed = group && group.hidden === false;
    if (confirm) confirm.click();
    return { rowFound: true, armed, confirmText };
  })()`);
  check(activationBefore.rowFound === true && activationBefore.armed === true
    && /Vehicles are not teleported/i.test(activationBefore.confirmText || '')
    && /learning epoch rotates/i.test(activationBefore.confirmText || ''),
  `explicit activation must arm a native confirmation with epoch/barrier/no-teleport warning: ${JSON.stringify(activationBefore)}`, failures);
  const pendingActivation = await waitUntil(`(() => {
    const box = document.getElementById('profile-activation-pending');
    if (!box) return null;
    return {
      status: box.getAttribute('data-status'),
      code: box.getAttribute('data-code'),
      resolveAtTick: box.getAttribute('data-resolve-at-tick'),
      text: box.textContent,
    };
  })()`, 'activation pending', 12000);
  const activationPendingDurable = await evaluate(`window.sim.profileTransfer.store.readActivation('profile-academy-local').then((read) => ({
    found: read.found === true,
    digest: read.found ? window.sim.savefile.savefileDigest(read.activation) : null,
  }))`);
  const worldDuringPending = await evaluate(`(() => {
    const sim = window.sim;
    return {
      fingerprint: sim.savefile.savefileDigest({
        progress: sim.missions.progress.snapshot(),
        settings: sim.settings.snapshot(),
        economy: {
          clock: sim.economy.clock.snapshot(),
          tariff: sim.economy.tariff.snapshot(),
          ledger: sim.economy.ledger.snapshot(),
          reviews: sim.economy.reviews.snapshot(),
          kpi: sim.economy.kpi.snapshot(),
          company: sim.economy.companyFinance.snapshot(),
        },
      }),
      hero: { x: sim.state.x, z: sim.state.z, yaw: sim.state.yaw },
    };
  })()`);
  check(Boolean(pendingActivation) && pendingActivation.status === 'PENDING' && pendingActivation.code === 'TICK_NOT_REACHED'
    && Number(pendingActivation.resolveAtTick) > 0 && /activated=false/.test(pendingActivation.text),
  'explicit activation first call must show PENDING/TICK_NOT_REACHED with no durable write', failures);
  check(activationPendingDurable.found === activationRowBeforePending.found
    && activationPendingDurable.digest === activationRowBeforePending.digest,
  'PENDING activation must not write or change the durable activation pointer', failures);
  check(worldDuringPending.fingerprint === worldBeforeProfile.fingerprint, 'PENDING activation must not change progress/settings/economy', failures);

  // Close panel, advance ticks to the barrier boundary, reopen and resolve explicitly.
  await pressKey('Escape', 'Escape', 27);
  await waitUntil(`window.sim.persistenceUi.panels.profileImport.panel.isOpen === false`, 'profile import closed for tick advance', 3000);
  const advanced = await evaluate(`(() => {
    const sim = window.sim;
    const target = Number(${JSON.stringify(pendingActivation?.resolveAtTick || 0)});
    let guard = 0;
    while (sim.data().tick < target && guard < 20) {
      sim.advance(1 / 120);
      guard += 1;
    }
    sim.pause(true);
    sim.hud.panel();
    return { tick: sim.data().tick, target };
  })()`);
  const reopened = await clickPauseRow('IMPORT PROFILE');
  check(Boolean(reopened), 'Import profile row must reopen to resolve pending activation', failures);
  const preActivation = await evaluate(`(() => {
    const sim = window.sim;
    const world = {
      fingerprint: sim.savefile.savefileDigest({
        progress: sim.missions.progress.snapshot(),
        settings: sim.settings.snapshot(),
        economy: {
          clock: sim.economy.clock.snapshot(),
          tariff: sim.economy.tariff.snapshot(),
          ledger: sim.economy.ledger.snapshot(),
          reviews: sim.economy.reviews.snapshot(),
          kpi: sim.economy.kpi.snapshot(),
          company: sim.economy.companyFinance.snapshot(),
        },
      }),
      hero: { x: sim.state.x, z: sim.state.z, yaw: sim.state.yaw },
      fleet: sim.fleetActors.list().map((actor) => ({ id: actor.vehicleId, x: actor.x, z: actor.z, yaw: actor.yaw, version: actor.appliedProfileVersion })),
    };
    return { world, tick: sim.data().tick };
  })()`);
  const resolveInfo = await waitUntil(`(() => {
    const button = document.getElementById('profile-activation-resolve');
    if (!button) return null;
    return { disabled: button.disabled, text: button.textContent, currentTick: window.sim.data().tick };
  })()`, 'resolve button ready', 4000);
  check(Boolean(resolveInfo) && resolveInfo.disabled === false && advanced.tick >= advanced.target,
    `resolve activation button must enable at tick boundary ${advanced.target}: ${JSON.stringify(resolveInfo)}`, failures);
  await evaluate(`document.getElementById('profile-activation-resolve').click()`);
  const activated = await waitUntil(`(() => {
    const box = document.getElementById('profile-activation-result');
    if (!box) return null;
    if (box.getAttribute('data-status') === 'PENDING') return null;
    return {
      ok: box.getAttribute('data-ok'),
      status: box.getAttribute('data-status'),
      activated: box.getAttribute('data-activated'),
      persisted: box.getAttribute('data-persisted'),
      learningEpoch: box.getAttribute('data-learning-epoch'),
      physicalUnchanged: box.getAttribute('data-physical-unchanged'),
      progressionCalls: box.getAttribute('data-progression-calls'),
      text: box.textContent,
    };
  })()`, 'activation committed', 15000);
  check(Boolean(activated) && activated.ok === 'true' && activated.status === 'COMMITTED'
    && activated.activated === 'true' && activated.persisted === 'true' && activated.physicalUnchanged === 'true'
    && activated.progressionCalls === '0' && /COMMITTED/.test(activated.text || '') && /no vehicle teleport/i.test(activated.text || ''),
  'explicit activation at tick boundary must COMMIT through barrier and report no teleport/progression calls', failures);
  const durableActivation = await evaluate(`window.sim.profileTransfer.store.readActivation('profile-academy-local').then((read) => read.found ? ({ activeVersionId: read.activation.activeVersionId, sequence: read.activation.sequence, learningEpoch: read.activation.learningEpoch, tick: read.activation.tick }) : null)`);
  check(Boolean(durableActivation) && durableActivation.activeVersionId === profileTargetId
    && Number.isSafeInteger(durableActivation.sequence) && durableActivation.sequence >= 2
    && durableActivation.learningEpoch === (tuned?.learningEpoch ?? 2) + 1,
  `explicit activation must persist pointer/epoch after barrier commit: ${JSON.stringify(durableActivation)} vs target ${profileTargetId} live epoch ${tuned?.learningEpoch}`, failures);
  const postActivation = await evaluate(`(() => {
    const sim = window.sim;
    return {
      fingerprint: sim.savefile.savefileDigest({
        progress: sim.missions.progress.snapshot(),
        settings: sim.settings.snapshot(),
        economy: {
          clock: sim.economy.clock.snapshot(),
          tariff: sim.economy.tariff.snapshot(),
          ledger: sim.economy.ledger.snapshot(),
          reviews: sim.economy.reviews.snapshot(),
          kpi: sim.economy.kpi.snapshot(),
          company: sim.economy.companyFinance.snapshot(),
        },
      }),
      hero: { x: sim.state.x, z: sim.state.z, yaw: sim.state.yaw },
      fleet: sim.fleetActors.list().map((actor) => ({ id: actor.vehicleId, x: actor.x, z: actor.z, yaw: actor.yaw, version: actor.appliedProfileVersion })),
    };
  })()`);
  check(postActivation.fingerprint === preActivation.world.fingerprint,
    'explicit activation must not change progress/settings/economy', failures);
  check(Math.abs(postActivation.hero.x - preActivation.world.hero.x) < 1e-9
    && Math.abs(postActivation.hero.z - preActivation.world.hero.z) < 1e-9
    && Math.abs(postActivation.hero.yaw - preActivation.world.hero.yaw) < 1e-9,
  'explicit activation must not teleport the hero vehicle', failures);
  check(JSON.stringify(postActivation.fleet) === JSON.stringify(preActivation.world.fleet),
    'explicit activation barrier must not teleport or move fleet actor positions immediately', failures);

  await pressKey('Escape', 'Escape', 27);
  await waitUntil(`window.sim.persistenceUi.panels.profileImport.panel.isOpen === false`, 'profile import closed', 3000);

  // Unpause and verify driving keys still work with closed panels + zero global listener additions.
  await evaluate(`window.sim.keys.clear(); if (window.sim.params.paused) { window.sim.pause(false); }`);
  await sleep(80);
  await key('keyDown', 'KeyW', 'w', 87);
  const drivingEnd = await maybeEvaluate(`({ keyW: window.sim.keys.has('KeyW'), activePanel: window.sim.panels.active ? window.sim.panels.active.id : null, visibleLayers: [...document.querySelectorAll('[data-panel-layer]')].filter((layer) => !layer.hidden).length })`);
  await key('keyUp', 'KeyW', 'w', 87);
  check(drivingEnd && drivingEnd.keyW === true && drivingEnd.activePanel === null && drivingEnd.visibleLayers === 0,
    'closed dialogs must not block driving keys or leave visible layers', failures);
  const globalAdds = await evaluate(`({ ...window.__probe.additions })`);
  check(globalAdds.window === 0 && globalAdds.document === 0,
    `persistence UI must add zero global listeners: ${JSON.stringify(globalAdds)}`, failures);

  const result = {
    ready,
    failures,
    consoleErrors: errors.slice(0, 5),
    initial: {
      closedCodes: initial.closedCodes,
      triggers: initial.triggers,
      serviceReads: initial.serviceReads,
    },
    pauseRows: pauseMenu ? pauseMenu.names.filter((name) => /SAVE GAME TO FILE|LOAD GAME FROM FILE|EXPORT PROFILE|IMPORT PROFILE/.test(name)) : [],
    save: {
      exportStatus: exportDone?.job.status ?? null,
      exportSteps: exportDone?.job.events ?? [],
      claimsBrowserWrite: exportDone?.job.claimsBrowserWrite ?? null,
      dbUnchanged: beforeExport === afterExport,
      cancelled: cancelledState?.job.status ?? null,
    },
    load: {
      previewId: previewed?.previewId ?? null,
      staleCode: staleResult?.importError?.code ?? null,
      staleDbUnchanged: beforeStaleDb === afterStaleDb,
      imported: importOutcome ? {
        ok: importOutcome.ok,
        xpDelta: importOutcome.xpDelta,
        economicRevision: importOutcome.economicRevision,
        launch: importOutcome.launch,
        paused: importOutcome.paused,
      } : null,
    },
    profile: {
      tuned: tuned ? { baseVersionId: tuned.baseVersionId, firstVersionId: tuned.firstVersionId, activeVersionId: tuned.activeVersionId, versionCount: tuned.versionCount, learningEpoch: tuned.learningEpoch } : null,
      targetVersionId: profileTargetId,
      exportCounts: profileExported && !profileExported.failed ? profileExported.result.counts : null,
      rawTelemetry: profileExported && !profileExported.failed ? profileExported.result.rawTelemetryIncluded : null,
      importedActivated: profileImported?.activated ?? null,
      activationBeforeImportFound: importBeforeConfirm.hadActivation,
      activationUnchangedByImport: activationAfterImport.rowDigest === importBeforeConfirm.beforeRowDigest,
      pending: pendingActivation ? { status: pendingActivation.status, code: pendingActivation.code, resolveAtTick: pendingActivation.resolveAtTick } : null,
      committed: activated ? { status: activated.status, activated: activated.activated, persisted: activated.persisted, learningEpoch: activated.learningEpoch, physicalUnchanged: activated.physicalUnchanged } : null,
      durableActivation,
      fleetPositionsUnchanged: JSON.stringify(postActivation.fleet) === JSON.stringify(preActivation.world.fleet),
      globalAdds,
    },
  };
  console.log('persistence UI probe:', JSON.stringify(result, null, 2));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 3).join(' | '));
  if (errors.length) console.error('console errors:', errors.slice(0, 5).join(' | '));

  if (!failures.length && !errors.length) {
    console.log('✓ persistence save/load/profile UI browser probe passed');
    ws.close();
    await cleanup(0);
  } else {
    for (const failure of failures) console.error('✗', failure);
    for (const error of errors.slice(0, 5)) console.error('✗ console:', error);
    ws.close();
    await cleanup(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
