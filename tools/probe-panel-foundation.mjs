#!/usr/bin/env node
/**
 * Headless browser accessibility/focus probe for src/ui/panels.js (PBI 336).
 *
 * Starts the static server, opens `/?test` in headless Chrome via the DevTools
 * protocol, mounts a read-only probe panel through `sim.panels`, sends real
 * keyboard events (Tab, Shift+Tab, Escape) and verifies:
 *   - closed panel: zero reads/renders, SKIPPED_CLOSED;
 *   - dialog has role=dialog, aria-modal, labelledby/describedby and
 *     type=button descendants; focus enters the dialog;
 *   - Tab/Shift+Tab stay trapped inside the dialog;
 *   - intent refusals surface the real code and keep the panel open;
 *   - Escape closes through the pause-focus port, restores the prior pause
 *     state and returns focus to the trigger;
 *   - opening zero global listeners on window/document.
 *
 *   node tools/probe-panel-foundation.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-panel-foundation.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_PORT || 5201);
const DEBUG_PORT = Number(process.env.PROBE_DEBUG_PORT || 9334);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-panel-probe-'));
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

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: `${BASE}/?test` });

  const deadline = Date.now() + 120000;
  let ready = null;
  while (Date.now() < deadline) {
    if (errors.length) break;
    ready = await evaluate(`(() => {
      if (!window.sim || !window.sim.panels) return null;
      const data = window.sim.data();
      return data.frames > 2 && document.getElementById('loading').hidden ? { frames: data.frames, paused: window.sim.params.paused } : null;
    })()`).catch(() => null);
    if (ready) break;
    await sleep(500);
  }
  if (!ready) {
    for (const error of errors.slice(0, 5)) console.error('console:', error);
    throw new Error('Game did not reach a ready first frame');
  }

  const failures = [];
  const setup = await evaluate(`(() => {
    const doc = document;
    // Unlock the existing audio host before counting: its first-gesture
    // visibilitychange listener belongs to src/fx/sound.js, not to panels.
    for (let i = 0; i < 2; i++) {
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyH', key: 'h' }));
      window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyH', key: 'h' }));
    }
    window.__probe = { reads: 0, renders: 0, intents: 0, projection: { value: 1, label: 'ready' }, globalAdds: { window: 0, document: 0 } };
    window.__origAdd = { window: window.addEventListener.bind(window), document: document.addEventListener.bind(document) };
    window.addEventListener = function(...args) { window.__probe.globalAdds.window++; return window.__origAdd.window(...args); };
    document.addEventListener = function(...args) { window.__probe.globalAdds.document++; return window.__origAdd.document(...args); };
    const panel = window.sim.panels.createPanel({
      id: 'probe',
      title: 'Probe panel',
      description: 'Accessible read-only probe dialog.',
      trigger: { label: 'Open probe panel', parent: doc.body, id: 'probe-trigger' },
      parent: doc.body,
      read() { window.__probe.reads++; return window.__probe.projection; },
      render(projection, ui) {
        window.__probe.renders++;
        ui.clear();
        const one = ui.button('Action one', { id: 'probe-action-one' });
        const two = ui.button('Action two', { id: 'probe-action-two' });
        const refuse = ui.intentButton('Refuse action', 'takeover', { vehicleId: 'taxi-1' }, { id: 'probe-refuse' });
        ui.add(one); ui.add(two); ui.add(refuse);
      },
      intents: {
        takeover(payload) {
          window.__probe.intents++;
          return { ok: false, code: 'PROBE_REFUSED', message: 'Denied by probe ' + payload.vehicleId };
        },
      },
    });
    window.__probePanel = panel;
    const closedRefresh = panel.refresh(0);
    const closedUpdate = window.sim.panels.update(0);
    const trigger = doc.getElementById('probe-trigger');
    trigger.focus();
    return {
      pausedBefore: window.sim.params.paused,
      closedRefresh: closedRefresh.code,
      closedUpdate: closedUpdate.code,
      readsClosed: window.__probe.reads,
      rendersClosed: window.__probe.renders,
      dialogHidden: panel.dialog.hidden,
      triggerType: trigger.getAttribute('type'),
      triggerFocused: doc.activeElement === trigger,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);

  check(ready.paused === false, 'baseline should be unpaused under ?test', failures);
  check(setup.pausedBefore === false, 'baseline probe state should be unpaused', failures);
  check(setup.closedRefresh === 'SKIPPED_CLOSED', 'closed refresh must return SKIPPED_CLOSED', failures);
  check(setup.closedUpdate === 'SKIPPED_CLOSED', 'closed host update must return SKIPPED_CLOSED', failures);
  check(setup.readsClosed === 0, 'closed panel must do zero reads', failures);
  check(setup.rendersClosed === 0, 'closed panel must do zero renders', failures);
  check(setup.dialogHidden === true, 'closed dialog must be hidden', failures);
  check(setup.triggerType === 'button', 'trigger must be type=button', failures);
  check(setup.triggerFocused === true, 'trigger must be focusable', failures);
  check(setup.globalAdds.window === 0 && setup.globalAdds.document === 0, 'creating a panel must add zero global listeners', failures);

  // Open by activating the native trigger, then send real keyboard events.
  const opened = await evaluate(`(() => {
    const doc = document;
    const trigger = doc.getElementById('probe-trigger');
    trigger.click();
    const panel = window.__probePanel;
    const dialog = panel.dialog;
    const active = doc.activeElement;
    const labelled = doc.getElementById(dialog.getAttribute('aria-labelledby'));
    const described = doc.getElementById(dialog.getAttribute('aria-describedby'));
    const buttons = [...dialog.querySelectorAll('button')];
    const inside = (node) => !!node && dialog.contains(node);
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      role: dialog.getAttribute('role'),
      modal: dialog.getAttribute('aria-modal'),
      titleText: labelled ? labelled.textContent : null,
      descriptionText: described ? described.textContent : null,
      dialogHidden: dialog.hidden,
      focusedInside: inside(active),
      focusedIsClose: active === panel.closeButton,
      closeType: panel.closeButton.getAttribute('type'),
      allButtonTypes: buttons.every((button) => button.getAttribute('type') === 'button'),
      buttonCount: buttons.length,
      reads: window.__probe.reads,
      renders: window.__probe.renders,
      ariaExpanded: trigger.getAttribute('aria-expanded'),
      focusedId: active && active.id,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(opened.open === true, 'trigger click must open the panel', failures);
  check(opened.paused === true, 'opening a modal panel must pause the host', failures);
  check(opened.role === 'dialog', 'dialog must have role=dialog', failures);
  check(opened.modal === 'true', 'dialog must set aria-modal=true', failures);
  check(opened.titleText === 'Probe panel', 'dialog must be labelled by its title', failures);
  check(opened.descriptionText === 'Accessible read-only probe dialog.', 'dialog must be described by its description', failures);
  check(opened.dialogHidden === false, 'open dialog must be visible', failures);
  check(opened.focusedInside === true, 'focus must enter the dialog on open', failures);
  check(opened.focusedIsClose === true, 'focus must land on the Close button on open', failures);
  check(opened.closeType === 'button', 'Close button must be type=button', failures);
  check(opened.allButtonTypes === true && opened.buttonCount === 4, 'all dialog buttons must be type=button (Close + 3 rendered)', failures);
  check(opened.reads === 1 && opened.renders === 1, 'opening must perform exactly one read + render', failures);
  check(opened.ariaExpanded === 'true', 'open trigger must expose aria-expanded=true', failures);
  check(opened.globalAdds.window === 0 && opened.globalAdds.document === 0, 'opening must add zero global listeners', failures);

  const activeId = async () => evaluate(`(() => { const p = window.__probePanel; const a = document.activeElement; return a ? (a === p.closeButton ? 'close' : a.id) : null; })()`);

  const focusOrder = [];
  focusOrder.push(await activeId());
  await pressKey('Tab', 'Tab', 9);
  focusOrder.push(await activeId());
  await pressKey('Tab', 'Tab', 9);
  focusOrder.push(await activeId());
  await pressKey('Tab', 'Tab', 9);
  focusOrder.push(await activeId());
  await pressKey('Tab', 'Tab', 9);
  focusOrder.push(await activeId());
  await pressKey('Tab', 'Tab', 9, 8);
  focusOrder.push(await activeId());
  await pressKey('Tab', 'Tab', 9, 8);
  focusOrder.push(await activeId());
  await pressKey('Tab', 'Tab', 9, 8);
  focusOrder.push(await activeId());
  await pressKey('Tab', 'Tab', 9, 8);
  focusOrder.push(await activeId());

  const expectedForward = ['close', 'probe-action-one', 'probe-action-two', 'probe-refuse', 'close'];
  const expectedBackward = ['probe-refuse', 'probe-action-two', 'probe-action-one', 'close'];
  check(
    JSON.stringify(focusOrder) === JSON.stringify([...expectedForward, ...expectedBackward]),
    `Tab/Shift+Tab must stay trapped in order (got ${JSON.stringify(focusOrder)})`,
    failures,
  );

  const intentProbe = await evaluate(`(() => {
    const panel = window.__probePanel;
    document.getElementById('probe-refuse').click();
    return {
      open: panel.isOpen,
      status: panel.status.textContent,
      intents: window.__probe.intents,
      reads: window.__probe.reads,
      renders: window.__probe.renders,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(intentProbe.open === true, 'refused intent must keep the panel open', failures);
  check(intentProbe.intents === 1, 'intent port must be invoked exactly once', failures);
  check(intentProbe.status.includes('PROBE_REFUSED') && intentProbe.status.includes('Denied by probe taxi-1'), 'intent refusal must surface the real code and message', failures);
  check(intentProbe.reads === 1 && intentProbe.renders === 1, 'intent must not fabricate reads/renders', failures);
  check(intentProbe.globalAdds.window === 0 && intentProbe.globalAdds.document === 0, 'intents/keyboard routing must add zero global listeners', failures);

  await evaluate(`document.getElementById('probe-trigger').focus()`);
  await pressKey('Escape', 'Escape', 27);
  await sleep(60);
  const closed = await evaluate(`(() => {
    const doc = document;
    const panel = window.__probePanel;
    const trigger = doc.getElementById('probe-trigger');
    const readsBefore = window.__probe.reads;
    const rendersBefore = window.__probe.renders;
    const afterRefresh = panel.refresh(24);
    return {
      open: panel.isOpen,
      dialogHidden: panel.dialog.hidden,
      layerHidden: panel.layer.hidden,
      paused: window.sim.params.paused,
      activeIsTrigger: doc.activeElement === trigger,
      ariaExpanded: trigger.getAttribute('aria-expanded'),
      reason: panel.lastCloseReason,
      closedRefreshCode: afterRefresh.code,
      readsDelta: window.__probe.reads - readsBefore,
      rendersDelta: window.__probe.renders - rendersBefore,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(closed.open === false, 'Escape must close the panel', failures);
  check(closed.dialogHidden === true && closed.layerHidden === true, 'closed dialog/layer must be hidden', failures);
  check(closed.paused === false, 'closing must restore the prior unpaused mode', failures);
  check(closed.activeIsTrigger === true, 'Escape must restore focus to the trigger', failures);
  check(closed.ariaExpanded === 'false', 'closed trigger must expose aria-expanded=false', failures);
  check(closed.reason === 'ESCAPE', 'Escape close must use the ESCAPE reason through the pause-focus port', failures);
  check(closed.closedRefreshCode === 'SKIPPED_CLOSED' && closed.readsDelta === 0 && closed.rendersDelta === 0, 'closed panel must return SKIPPED_CLOSED with zero reads/renders', failures);
  check(closed.globalAdds.window === 0 && closed.globalAdds.document === 0, 'Tab/Escape routing must add zero global listeners', failures);

  // Verify exact pause restoration when the host was already paused before opening.
  const pausedRoundTrip = await evaluate(`(() => {
    const doc = document;
    const panel = window.__probePanel;
    const trigger = doc.getElementById('probe-trigger');
    window.sim.pause(true);
    trigger.focus();
    trigger.click();
    const openedWhilePaused = { paused: window.sim.params.paused, pauseHidden: document.getElementById('pause').hidden, open: panel.isOpen };
    return { openedWhilePaused };
  })()`);
  check(pausedRoundTrip.openedWhilePaused.open === true && pausedRoundTrip.openedWhilePaused.paused === true, 'panel must open while host was paused', failures);
  check(pausedRoundTrip.openedWhilePaused.pauseHidden === true, 'pause menu must stay hidden behind the modal panel', failures);
  await pressKey('Escape', 'Escape', 27);
  await sleep(60);
  const pausedRestored = await evaluate(`(() => {
    const doc = document;
    const panel = window.__probePanel;
    const trigger = doc.getElementById('probe-trigger');
    const restored = {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      pauseVisible: !document.getElementById('pause').hidden,
      activeIsTrigger: doc.activeElement === trigger,
    };
    window.sim.pause(false);
    return restored;
  })()`);
  check(pausedRestored.open === false, 'panel must close from paused open', failures);
  check(pausedRestored.paused === true, 'closing must restore the prior paused mode', failures);
  check(pausedRestored.pauseVisible === true, 'closing back to paused mode must restore the pause menu', failures);
  check(pausedRestored.activeIsTrigger === true, 'focus must restore to the trigger after paused round-trip', failures);

  await evaluate(`(() => {
    window.__probePanel.dispose();
    const panel = window.__probePanel;
    window.addEventListener = window.__origAdd.window;
    document.addEventListener = window.__origAdd.document;
    return {
      layerRemoved: !document.getElementById('panel-probe-dialog'),
      triggerRemoved: !document.getElementById('probe-trigger'),
      globalAdds: { ...window.__probe.globalAdds },
      finalPaused: window.sim.params.paused,
    };
  })()`);

  const result = {
    ready,
    setup,
    opened,
    focusOrder,
    intentProbe,
    closed,
    pausedRoundTrip,
    pausedRestored,
    framesAfter: (await evaluate('window.sim.data().frames')).frames,
    failures,
  };
  console.log('panel probe:', JSON.stringify(result, null, 2));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 3).join(' | '));
  if (errors.length) console.error('console errors:', errors.slice(0, 5).join(' | '));

  if (!failures.length && !errors.length) {
    console.log('✓ panel foundation browser accessibility/focus probe passed');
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
