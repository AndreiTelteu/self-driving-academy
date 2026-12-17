#!/usr/bin/env node
/**
 * Headless browser probe for persisted settings, remapping and reload (PBI 345).
 *
 * Starts the static server, opens `/?test` in headless Chrome via the DevTools
 * protocol and verifies the real browser path:
 *   - missing repository settings load documented defaults with DEFAULTS source;
 *   - `O` opens the native accessible Settings dialog on `sim.panels` with
 *     focus trap/restore, Escape through the pause-focus port and zero
 *     `window`/`document` listeners added;
 *   - remapping `TAKE_MANUAL` to `K` through the dialog writes the repository
 *     `settings` store and refuses reserved (`M`/`L`/`G`) and duplicate keys;
 *   - a remapped key produces the same abstract mode action and drives the
 *     mode controller in live play;
 *   - preferences apply to runtime params and survive a real page reload.
 *
 *   node tools/probe-settings.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-settings.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_PORT || 5202);
const DEBUG_PORT = Number(process.env.PROBE_DEBUG_PORT || 9335);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-settings-probe-'));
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
    await sleep(30);
  };
  const waitForSim = async (timeoutMs = 120000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (errors.length) return null;
      const ready = await evaluate(`(() => {
        if (!window.sim || !window.sim.settings || !window.sim.settingsPanel) return null;
        const status = window.sim.settings.status();
        const data = window.sim.data();
        if (!(data.frames > 2) || !document.getElementById('loading').hidden) return null;
        if (status.state !== 'READY') return { waiting: status.state };
        return {
          frames: data.frames,
          paused: window.sim.params.paused,
          storage: status.state,
          role: status.role,
        };
      })()`).catch(() => null);
      if (ready && !ready.waiting) return ready;
      await sleep(200);
    }
    return null;
  };
  const waitUntilExpression = async (expression, timeoutMs = 8000) => {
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
    throw new Error('Game did not reach a ready first frame with settings storage READY');
  }

  const failures = [];
  // Unlock the existing audio host before counting: its first-gesture
  // visibilitychange listener belongs to src/fx/sound.js, not to panels.
  await evaluate(`(() => {
    for (let i = 0; i < 2; i++) {
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyH', key: 'h' }));
      window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyH', key: 'h' }));
    }
  })()`);
  const initial = await evaluate(`(() => {
    const read = window.sim.settings.read();
    window.__probe = {
      globalAdds: { window: 0, document: 0 },
      origWindowAdd: window.addEventListener.bind(window),
      origDocumentAdd: document.addEventListener.bind(document),
    };
    window.addEventListener = function(...args) { window.__probe.globalAdds.window++; return window.__probe.origWindowAdd(...args); };
    document.addEventListener = function(...args) { window.__probe.globalAdds.document++; return window.__probe.origDocumentAdd(...args); };
    const panel = window.sim.settingsPanel.panel;
    const closedRefresh = panel.refresh(0);
    return {
      settingsSource: read.settingsSource,
      version: read.version,
      bindings: { ...read.controlPreferences.bindings },
      preferences: { ...read.controlPreferences.preferences },
      storageState: read.storage.state,
      storageRole: read.storage.role,
      lastLoadCode: read.storage.lastLoad && read.storage.lastLoad.code,
      closedRefresh: closedRefresh.code,
      closedReads: closedRefresh.reads,
      closedRenders: closedRefresh.renders,
      panelReads: panel.stats().reads,
      panelRenders: panel.stats().renders,
      hotkey: read.settingsHotkey,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);

  check(initial.settingsSource === 'DEFAULTS', 'missing settings row must load DEFAULTS source', failures);
  check(initial.lastLoadCode === 'DEFAULTS', 'missing row load must report DEFAULTS', failures);
  check(initial.version === 1, 'defaults start at ControlPreferences version 1', failures);
  check(initial.bindings.TAKE_MANUAL === 'KeyE' && initial.bindings.REQUEST_LEARNING === 'KeyU'
    && initial.bindings.RETURN_TO_AUTO === 'KeyZ' && initial.bindings.LEAVE_LEARNING === null,
  'documented default bindings must load', failures);
  check(initial.preferences.cameraMode === 0 && initial.preferences.units === 'metric'
    && initial.preferences.quality === 0 && initial.preferences.weather === 0
    && initial.preferences.muted === false,
  'documented default preferences must load', failures);
  check(initial.storageState === 'READY' && initial.storageRole === 'WRITER',
    'settings repository must be READY with WRITER role in the browser', failures);
  check(initial.closedRefresh === 'SKIPPED_CLOSED' && initial.closedReads === 0
    && initial.closedRenders === 0 && initial.panelReads === 0 && initial.panelRenders === 0,
  'closed settings panel must do zero reads/renders', failures);
  check(initial.hotkey === 'KeyO', 'settings hotkey must be documented as KeyO', failures);
  check(initial.globalAdds.window === 0 && initial.globalAdds.document === 0,
    'initialising settings must add zero global listeners', failures);

  // Open the settings dialog with the real O hotkey.
  await pressKey('KeyO', 'o', 79);
  const opened = await waitUntilExpression(`(() => {
    const active = window.sim.panels.active;
    if (!active || active.id !== 'settings') return null;
    const panel = window.sim.settingsPanel.panel;
    const dialog = panel.dialog;
    const labelled = document.getElementById(dialog.getAttribute('aria-labelledby'));
    const described = document.getElementById(dialog.getAttribute('aria-describedby'));
    const buttons = [...dialog.querySelectorAll('button')];
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      role: dialog.getAttribute('role'),
      modal: dialog.getAttribute('aria-modal'),
      label: labelled ? labelled.textContent : null,
      description: described ? described.textContent : null,
      focusedInside: dialog.contains(document.activeElement),
      allButtonTypes: buttons.length > 0 && buttons.every((button) => button.getAttribute('type') === 'button'),
      keyLabel: document.getElementById('settings-key-TAKE_MANUAL').textContent,
      prefCamera: document.getElementById('settings-pref-cameraMode').textContent,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(Boolean(opened), 'O hotkey must open the settings dialog', failures);
  if (opened) {
    check(opened.open === true && opened.paused === true, 'settings dialog must open as a modal pause host', failures);
    check(opened.role === 'dialog' && opened.modal === 'true', 'settings dialog needs role=dialog and aria-modal=true', failures);
    check(opened.label === 'Settings' && typeof opened.description === 'string' && opened.description.length > 0,
      'settings dialog must be labelled and described', failures);
    check(opened.focusedInside === true, 'focus must enter the settings dialog', failures);
    check(opened.allButtonTypes === true, 'all settings buttons must be type=button', failures);
    check(opened.keyLabel === 'E' && opened.prefCamera === 'Chase', 'settings dialog must render default rows', failures);
    check(opened.globalAdds.window === 0 && opened.globalAdds.document === 0,
      'opening settings must add zero global listeners', failures);
  }

  // Focus trap with real Tab keys, then remap TAKE_MANUAL -> K through the dialog.
  await pressKey('Tab', 'Tab', 9);
  await pressKey('Tab', 'Tab', 9, 8);
  const trapped = await evaluate(`window.sim.settingsPanel.panel.dialog.contains(document.activeElement)`);
  check(trapped === true, 'Tab/Shift+Tab must stay trapped inside the settings dialog', failures);

  const captureStarted = await evaluate(`(() => {
    document.getElementById('settings-rebind-TAKE_MANUAL').click();
    return {
      capturing: window.sim.settingsPanel.capturing(),
      status: window.sim.settingsPanel.panel.status.textContent,
    };
  })()`);
  check(captureStarted.capturing === true && /CAPTURING/.test(captureStarted.status),
    'Rebind must enter key capture mode', failures);
  await pressKey('KeyK', 'k', 75);
  const remapped = await waitUntilExpression(`(() => {
    const read = window.sim.settings.read();
    if (read.version < 2) return null;
    if (!read.storage.lastSave || read.storage.lastSave.code !== 'SAVED') return null;
    const panel = window.sim.settingsPanel.panel;
    return {
      version: read.version,
      source: read.settingsSource,
      bindings: { ...read.controlPreferences.bindings },
      lastSave: read.storage.lastSave,
      keyLabel: document.getElementById('settings-key-TAKE_MANUAL').textContent,
      status: panel.status.textContent,
      modesBinding: window.sim.modes.bindings.TAKE_MANUAL,
      resolveK: window.sim.settings.resolveAction('KeyK'),
      resolveE: window.sim.settings.resolveAction('KeyE'),
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(Boolean(remapped), 'remapping through the dialog must save to the repository', failures);
  if (remapped) {
    check(remapped.version === 2, 'remap must bump ControlPreferences version to 2', failures);
    check(remapped.source === 'REPOSITORY', 'saved settings must report REPOSITORY source', failures);
    check(remapped.bindings.TAKE_MANUAL === 'KeyK', 'persisted binding must be KeyK', failures);
    check(remapped.lastSave.status === 'COMMITTED' && remapped.lastSave.version === 2,
      'settings save must follow a durable COMMITTED transaction', failures);
    check(remapped.keyLabel === 'K', 'settings row must show the saved remapped key', failures);
    check(/SETTINGS_SAVED/.test(remapped.status), 'dialog status must report SETTINGS_SAVED', failures);
    check(remapped.modesBinding === 'KeyK', 'mode controller bindings must mirror persisted remap', failures);
    check(remapped.resolveK === 'TAKE_MANUAL' && remapped.resolveE === null,
      'remapped key resolves to TAKE_MANUAL while old key is unbound', failures);
    check(remapped.globalAdds.window === 0 && remapped.globalAdds.document === 0,
      'remapping must add zero global listeners', failures);
  }

  // Reserved and duplicate remaps are refused without version changes or writes.
  const refusals = await evaluate(`(async () => {
    const reserved = await window.sim.settings.remap('TAKE_MANUAL', 'KeyM');
    const duplicate = await window.sim.settings.remap('TAKE_MANUAL', 'KeyU');
    const read = window.sim.settings.read();
    return {
      reserved: { ok: reserved.ok, code: reserved.code },
      duplicate: { ok: duplicate.ok, code: duplicate.code, conflictAction: duplicate.conflictAction },
      version: read.version,
      lastSaveVersion: read.storage.lastSave && read.storage.lastSave.version,
      bindings: { ...read.controlPreferences.bindings },
    };
  })()`);
  check(refusals.reserved.ok === false && refusals.reserved.code === 'RESERVED_KEY_COLLISION',
    'reserved base key M must be refused', failures);
  check(refusals.duplicate.ok === false && refusals.duplicate.code === 'DUPLICATE_BINDING'
    && refusals.duplicate.conflictAction === 'REQUEST_LEARNING',
  'duplicate binding must be refused with conflict owner', failures);
  check(refusals.version === 2 && refusals.lastSaveVersion === 2
    && refusals.bindings.TAKE_MANUAL === 'KeyK',
  'refused remaps must not bump version or write', failures);

  // Change persisted preferences through the dialog and verify runtime application.
  await evaluate(`document.getElementById('settings-cycle-cameraMode').click()`);
  const cameraApplied = await waitUntilExpression(`(() => {
    const read = window.sim.settings.read();
    if (read.version < 3 || read.controlPreferences.preferences.cameraMode !== 1) return null;
    if (!read.storage.lastSave || read.storage.lastSave.version < 3) return null;
    return {
      version: read.version,
      cameraMode: read.controlPreferences.preferences.cameraMode,
      cam: window.sim.params.cam,
      label: document.getElementById('settings-pref-cameraMode').textContent,
    };
  })()`);
  check(Boolean(cameraApplied), 'camera preference must save and apply', failures);
  if (cameraApplied) {
    check(cameraApplied.cam === 1 && cameraApplied.label === 'Low chase',
      'persisted camera mode must apply to runtime params and dialog label', failures);
  }
  await evaluate(`document.getElementById('settings-cycle-muted').click()`);
  const mutedApplied = await waitUntilExpression(`(() => {
    const read = window.sim.settings.read();
    if (read.version < 4 || read.controlPreferences.preferences.muted !== true) return null;
    if (!read.storage.lastSave || read.storage.lastSave.version < 4) return null;
    return {
      version: read.version,
      muted: read.controlPreferences.preferences.muted,
      runtimeMuted: window.sim.params.muted,
      label: document.getElementById('settings-pref-muted').textContent,
    };
  })()`);
  check(Boolean(mutedApplied), 'mute preference must save and apply', failures);
  if (mutedApplied) {
    check(mutedApplied.runtimeMuted === true && mutedApplied.label === 'Muted',
      'persisted audio preference must apply to runtime params', failures);
  }

  // Escape closes through the pause-focus port and restores focus/pause state.
  await pressKey('Escape', 'Escape', 27);
  await sleep(100);
  const closed = await evaluate(`(() => {
    const panel = window.sim.settingsPanel.panel;
    const active = document.activeElement;
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      dialogHidden: panel.dialog.hidden,
      reason: panel.lastCloseReason,
      focusId: active ? active.id : null,
      onVisibleCanvas: Boolean(active && (active.id === 'gl' || active.id === 'gpu') && !active.hidden),
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(closed.open === false && closed.dialogHidden === true && closed.reason === 'ESCAPE',
    'Escape must close the settings dialog through the host port', failures);
  check(closed.paused === false, 'closing settings must restore the prior unpaused mode', failures);
  check(closed.onVisibleCanvas === true, 'closing settings must restore focus to the visible presentation canvas', failures);
  check(closed.globalAdds.window === 0 && closed.globalAdds.document === 0,
    'closing settings must add zero global listeners', failures);

  // Remapped key drives the real mode authority; old key no longer triggers; Z still works.
  await pressKey('KeyK', 'k', 75);
  const manual = await waitUntilExpression(`(() => {
    const v = window.sim.modes.getVehicle('vehicle:hero:0');
    if (!v || v.mode !== 'MANUAL') return null;
    return { mode: v.mode, segments: window.sim.modes.openSegments().map((s) => s.mode) };
  })()`);
  check(Boolean(manual) && manual.segments.includes('MANUAL'),
    'remapped K key must produce TAKE_MANUAL and open a MANUAL segment', failures);
  await pressKey('KeyZ', 'z', 90);
  const auto = await waitUntilExpression(`(() => {
    const v = window.sim.modes.getVehicle('vehicle:hero:0');
    return v && v.mode === 'AUTO' && window.sim.modes.openSegments().length === 0;
  })()`);
  check(auto === true, 'default Z key must still return to AUTO and close the segment', failures);
  await pressKey('KeyE', 'e', 69);
  await sleep(250);
  const oldKeyIgnored = await evaluate(`(() => {
    const v = window.sim.modes.getVehicle('vehicle:hero:0');
    return { mode: v.mode, segments: window.sim.modes.openSegments().length };
  })()`);
  check(oldKeyIgnored.mode === 'AUTO' && oldKeyIgnored.segments === 0,
    'old E key must stay unbound after remapping TAKE_MANUAL to K', failures);

  // Real reload: persisted settings load with REPOSITORY source and apply again.
  await send('Page.reload');
  await sleep(300);
  const readyAfterReload = await waitForSim();
  let reloaded = null;
  let manualAfterReload = null;
  check(Boolean(readyAfterReload), 'reload must reach a ready first frame', failures);
  if (readyAfterReload) {
    await sleep(150);
    reloaded = await evaluate(`(() => {
      const read = window.sim.settings.read();
      return {
        settingsSource: read.settingsSource,
        lastLoadCode: read.storage.lastLoad && read.storage.lastLoad.code,
        version: read.version,
        bindings: { ...read.controlPreferences.bindings },
        preferences: { ...read.controlPreferences.preferences },
        storageRole: read.storage.role,
        runtimeCam: window.sim.params.cam,
        runtimeMuted: window.sim.params.muted,
        modesBinding: window.sim.modes.bindings.TAKE_MANUAL,
        resolveK: window.sim.settings.resolveAction('KeyK'),
        resolveE: window.sim.settings.resolveAction('KeyE'),
      };
    })()`);
    check(reloaded.settingsSource === 'REPOSITORY' && reloaded.lastLoadCode === 'LOADED',
      'reload must load persisted settings with REPOSITORY source', failures);
    check(reloaded.version === 4, 'reload must keep the persisted monotonic version 4', failures);
    check(reloaded.bindings.TAKE_MANUAL === 'KeyK',
      'reload must keep the remapped TAKE_MANUAL key K', failures);
    check(reloaded.preferences.cameraMode === 1 && reloaded.preferences.muted === true,
      'reload must keep persisted camera and audio preferences', failures);
    check(reloaded.storageRole === 'WRITER', 'reload must reclaim the writer role', failures);
    check(reloaded.runtimeCam === 1 && reloaded.runtimeMuted === true,
      'persisted preferences must apply to runtime params after reload', failures);
    check(reloaded.modesBinding === 'KeyK' && reloaded.resolveK === 'TAKE_MANUAL'
      && reloaded.resolveE === null,
    'reloaded remap must mirror to mode bindings and resolve the same action', failures);

    await pressKey('KeyK', 'k', 75);
    manualAfterReload = await waitUntilExpression(`(() => {
      const v = window.sim.modes.getVehicle('vehicle:hero:0');
      if (!v || v.mode !== 'MANUAL') return null;
      return { mode: v.mode, segments: window.sim.modes.openSegments().map((s) => s.mode) };
    })()`);
    check(Boolean(manualAfterReload) && manualAfterReload.segments.includes('MANUAL'),
      'remapped K key must still take manual control after reload', failures);
  }

  await evaluate(`(() => {
    window.addEventListener = window.__probe ? window.__probe.origWindowAdd : window.addEventListener;
    document.addEventListener = window.__probe ? window.__probe.origDocumentAdd : document.addEventListener;
  })()`).catch(() => {});

  const result = {
    ready,
    initial,
    opened,
    captureStarted,
    remapped,
    refusals,
    cameraApplied,
    mutedApplied,
    closed,
    manual,
    oldKeyIgnored,
    readyAfterReload,
    reloaded,
    manualAfterReload,
    failures,
  };
  console.log('settings probe:', JSON.stringify(result, null, 2));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 3).join(' | '));
  if (errors.length) console.error('console errors:', errors.slice(0, 5).join(' | '));

  if (!failures.length && !errors.length) {
    console.log('✓ settings remap + reload browser probe passed');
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
