#!/usr/bin/env node
/**
 * Headless browser probe for the learning/profile UI (PBI 346).
 *
 * Starts the static server, opens `/?test` in headless Chrome via the DevTools
 * protocol and verifies the real browser composition:
 *   - F2 opens the accessible learning/profile dialog; closed panel does zero
 *     reads/renders, focus trap/Escape restore work and zero global listeners
 *     are added;
 *   - a real closed eligible LEARNING segment produces a RESULT notification
 *     labeled exactly `candidate validat, nu publicat` with data-published=false
 *     before activation, and only a real APPLIED activation yields PUBLISHED;
 *   - the panel explanations show consumed keys/values from the real snapshot;
 *   - MANUAL_TUNING sliders require confirmation, create a real immutable
 *     MANUAL_TUNING version with no evidence/XP and refuse NO_DIFFERENCES,
 *     CANCEL_WITHOUT_DIFFERENCES/CANCELLED and STALE_BASE with real codes;
 *   - restore, reset style and new profile use real barriers, keep progression
 *     counters at zero and surface real refusal/status codes.
 *
 *   node tools/probe-learning-ui.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-learning-ui.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_PORT || 5203);
const DEBUG_PORT = Number(process.env.PROBE_DEBUG_PORT || 9336);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-learning-probe-'));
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
        if (!window.sim || !window.sim.learningPanel || !window.sim.learning) return null;
        const data = window.sim.data();
        if (!(data.frames > 2) || !document.getElementById('loading').hidden) return null;
        return { frames: data.frames, tick: data.tick, paused: window.sim.params.paused };
      })()`).catch(() => null);
      if (ready) return ready;
      await sleep(200);
    }
    return null;
  };
  const waitUntilExpression = async (expression, timeoutMs = 12000) => {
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
    throw new Error('Game did not reach a ready first frame with the learning UI');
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
    window.__probe = {
      globalAdds: { window: 0, document: 0 },
      origWindowAdd: window.addEventListener.bind(window),
      origDocumentAdd: document.addEventListener.bind(document),
    };
    window.addEventListener = function(...args) { window.__probe.globalAdds.window++; return window.__probe.origWindowAdd(...args); };
    document.addEventListener = function(...args) { window.__probe.globalAdds.document++; return window.__probe.origDocumentAdd(...args); };
    const panel = window.sim.learningPanel.panel;
    const closed = panel.refresh(0);
    const notifications = document.getElementById('learning-notifications');
    return {
      closedCode: closed.code,
      closedReads: closed.reads,
      closedRenders: closed.renders,
      panelReads: panel.stats().reads,
      panelRenders: panel.stats().renders,
      serviceReads: window.sim.learningUi.stats().counters.reads,
      profileId: window.sim.learning.barrier.getState().profileId,
      activeVersion: window.sim.learning.barrier.getState().activeVersionId,
      baseVersion: window.sim.learning.barrier.getState().baseVersionId,
      versionCount: window.sim.learning.store.listVersions().length,
      notificationsRole: notifications ? notifications.getAttribute('role') : null,
      notificationsLive: notifications ? notifications.getAttribute('aria-live') : null,
      notificationsHidden: notifications ? notifications.hidden : true,
      notificationRows: notifications ? notifications.children.length : 0,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(initial.closedCode === 'SKIPPED_CLOSED' && initial.closedReads === 0 && initial.closedRenders === 0,
    'closed learning panel must do zero reads/renders', failures);
  check(initial.panelReads === 0 && initial.panelRenders === 0 && initial.serviceReads === 0,
    'closed learning panel must not call the service read', failures);
  check(initial.profileId === 'profile-academy-local'
    && initial.activeVersion === 'profile-academy-local-v1'
    && initial.baseVersion === 'profile-academy-local-v1'
    && initial.versionCount === 1,
  'initial real profile store/base must be present', failures);
  check(initial.notificationsRole === 'status' && initial.notificationsLive === 'polite'
    && initial.notificationsHidden === true && initial.notificationRows === 0,
  'transient notification region must be an empty polite status region', failures);
  check(initial.globalAdds.window === 0 && initial.globalAdds.document === 0,
    'initialising the learning UI must add zero global listeners', failures);

  // Open via the real F2 command key.
  await pressKey('F2', 'F2', 113);
  const opened = await waitUntilExpression(`(() => {
    const active = window.sim.panels.active;
    if (!active || active.id !== 'learning') return null;
    const panel = window.sim.learningPanel.panel;
    const dialog = panel.dialog;
    const labelled = document.getElementById(dialog.getAttribute('aria-labelledby'));
    const described = document.getElementById(dialog.getAttribute('aria-describedby'));
    const buttons = [...dialog.querySelectorAll('button')];
    const sliders = [...dialog.querySelectorAll('input[type="range"]')];
    const text = dialog.textContent;
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      role: dialog.getAttribute('role'),
      modal: dialog.getAttribute('aria-modal'),
      label: labelled ? labelled.textContent : null,
      description: described ? described.textContent : null,
      focusedInside: dialog.contains(document.activeElement),
      allButtonTypes: buttons.length >= 6 && buttons.every((button) => button.getAttribute('type') === 'button'),
      sliderCount: sliders.length,
      keyRowCount: document.getElementById('learning-key-rows').children.length,
      historyRows: document.getElementById('learning-history').children.length,
      profileId: document.getElementById('learning-profile-id').textContent,
      activeVersion: document.getElementById('learning-active-version').textContent,
      baseVersion: document.getElementById('learning-base-version').textContent,
      epoch: document.getElementById('learning-learning-epoch').textContent,
      checksum: document.getElementById('learning-checksum').textContent,
      reservedRow: document.getElementById('learning-key-yellow_stop_probability').textContent,
      warning: document.getElementById('learning-warning') ? document.getElementById('learning-warning').textContent : text,
      hasNoPenaltyWording: !/\\bpenalt|pierdere|penaliz|XP loss/i.test(text),
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(Boolean(opened), 'F2 hotkey must open the learning/profile dialog', failures);
  if (opened) {
    check(opened.open === true && opened.paused === true, 'learning dialog must open as a modal pause host', failures);
    check(opened.role === 'dialog' && opened.modal === 'true', 'learning dialog needs role=dialog and aria-modal=true', failures);
    check(opened.label === 'Learning & profile' && typeof opened.description === 'string' && opened.description.length > 0,
      'learning dialog must be labelled and described', failures);
    check(opened.focusedInside === true, 'focus must enter the learning dialog', failures);
    check(opened.allButtonTypes === true, 'all learning buttons must be type=button', failures);
    check(opened.sliderCount === 24, 'manual tuning must expose 24 V1 sliders', failures);
    check(opened.keyRowCount === 80, 'active version key rows must cover all 80 catalog keys', failures);
    check(opened.historyRows === 1, 'version history must show the real base version', failures);
    check(opened.profileId === 'profile-academy-local' && opened.activeVersion === 'profile-academy-local-v1'
      && opened.baseVersion === 'profile-academy-local-v1' && opened.epoch === '0',
    'learning panel must render the real profile/base/epoch read model', failures);
    check(/verified/.test(opened.checksum), 'checksum status must verify the real base version', failures);
    check(/RESERVED/.test(opened.reservedRow) && /null/.test(opened.reservedRow),
      'reserved key row must display RESERVED/null', failures);
    check(opened.hasNoPenaltyWording === true, 'learning panel must not promise XP loss or penalties', failures);
    check(opened.globalAdds.window === 0 && opened.globalAdds.document === 0,
      'opening the learning dialog must add zero global listeners', failures);
  }

  await pressKey('Tab', 'Tab', 9);
  await pressKey('Tab', 'Tab', 9, 8);
  const trapped = await evaluate(`window.sim.learningPanel.panel.dialog.contains(document.activeElement)`);
  check(trapped === true, 'Tab/Shift+Tab must stay trapped inside the learning dialog', failures);

  await pressKey('Escape', 'Escape', 27);
  await sleep(100);
  const closed = await evaluate(`(() => {
    const panel = window.sim.learningPanel.panel;
    const active = document.activeElement;
    const readsBefore = window.sim.learningUi.stats().counters.reads;
    const afterRefresh = panel.refresh(24);
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      dialogHidden: panel.dialog.hidden,
      reason: panel.lastCloseReason,
      onVisibleCanvas: Boolean(active && (active.id === 'gl' || active.id === 'gpu') && !active.hidden),
      closedRefresh: afterRefresh.code,
      closedReads: afterRefresh.reads,
      closedRenders: afterRefresh.renders,
      readsDelta: window.sim.learningUi.stats().counters.reads - readsBefore,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(closed.open === false && closed.dialogHidden === true && closed.reason === 'ESCAPE',
    'Escape must close the learning dialog through the host port', failures);
  check(closed.paused === false, 'closing the learning dialog must restore the prior unpaused mode', failures);
  check(closed.onVisibleCanvas === true, 'closing must restore focus to the visible presentation canvas', failures);
  check(closed.closedRefresh === 'SKIPPED_CLOSED' && closed.closedReads === 0 && closed.closedRenders === 0
    && closed.readsDelta === 0,
  'closed learning panel must stay zero-read/zero-render', failures);
  check(closed.globalAdds.window === 0 && closed.globalAdds.document === 0,
    'closing the learning dialog must add zero global listeners', failures);

  // Real learning composition: submit one closed eligible LEARNING segment.
  const learning = await evaluate(`(() => {
    const loop = window.sim.learning.loop;
    const ctx = loop.getContext();
    const tick = window.sim.data().tick;
    const segmentId = 'segment:probe-learning-1';
    const segment = {
      segmentId,
      sessionId: ctx.sessionId,
      worldEpoch: ctx.worldEpoch,
      playerId: ctx.playerId,
      profileId: ctx.profileId,
      learningEpoch: ctx.learningEpoch,
      baseVersionId: ctx.baseVersionId,
      mode: 'LEARNING',
      learningEligible: true,
      state: 'CLOSED',
      closeTick: tick,
    };
    const key = 'speed_delta_urban';
    const opportunityId = 'opp:' + segmentId;
    const reads = {
      key,
      evidenceEntries: [{
        key,
        opportunity: {
          opportunityId, occurrence: 0, kind: 'RED', sessionId: ctx.sessionId, worldEpoch: ctx.worldEpoch,
          vehicleId: 'vehicle:hero:0', incarnation: 0, segmentId, state: 'RESOLVED', learningEligible: true, outcome: 'HELD',
        },
        window: {
          opportunityId, occurrence: 0, kind: 'RED', sessionId: ctx.sessionId, worldEpoch: ctx.worldEpoch,
          vehicleId: 'vehicle:hero:0', incarnation: 0, segmentId, segmentMode: 'LEARNING',
          learningEligible: true, label: 'FREE_TRAFFIC', class: 'ELIGIBLE',
        },
        prefix: true,
        observedTicks: 1200,
      }],
      factsByKey: {
        [key]: [
          { speedMps: 14, postedLimitMps: 10, roadKind: 'URBAN', observedTicks: 600 },
          { speedMps: 14, postedLimitMps: 10, roadKind: 'URBAN', observedTicks: 600 },
        ],
      },
    };
    const submitted = loop.submitClosedSegment(segment, reads, { tick });
    const drained = loop.drain({ tick });
    const outcome = drained.outcomes[0] || null;
    window.sim.learning.notifications.sync(tick);
    const explanation = loop.listExplanations()[0] || null;
    const notification = document.getElementById('learning-notifications');
    return {
      submittedStatus: submitted.status,
      outcomeStatus: outcome ? outcome.status : null,
      outcomeVersionId: outcome ? outcome.versionId : null,
      explanation: explanation ? {
        status: explanation.status,
        versionId: explanation.versionId,
        signature: explanation.signature,
        change: explanation.changes && explanation.changes[0] ? {
          key: explanation.changes[0].key,
          previousValue: explanation.changes[0].previousValue,
          nextValue: explanation.changes[0].nextValue,
          unit: explanation.changes[0].unit,
          evidenceCount: explanation.changes[0].evidenceCount,
          contexts: explanation.changes[0].contexts,
          sourceSegments: explanation.changes[0].sourceSegments,
          confidence: explanation.changes[0].confidence,
        } : null,
      } : null,
      appliedPublications: loop.getState().appliedPublications,
      lastPublication: loop.getLastPublication(),
      pendingCommand: window.sim.learning.activation.getPendingCommand(),
      notificationText: notification ? notification.textContent : '',
      notificationRows: notification ? [...notification.children].map((node) => ({
        state: node.getAttribute('data-state'),
        published: node.getAttribute('data-published'),
        text: node.textContent,
      })) : [],
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(learning.outcomeStatus === 'COMPOSED' && Boolean(learning.outcomeVersionId),
    'real closed LEARNING segment must compose a version', failures);
  check(learning.appliedPublications === 0 && learning.lastPublication === null,
    'composition must not count as applied/published before real activation', failures);
  check(learning.pendingCommand && learning.pendingCommand.status === 'PENDING',
    'real activation command must be pending before the next tick', failures);
  const beforePublishedRows = learning.notificationRows.filter((row) => row.state === 'PUBLISHED');
  check(beforePublishedRows.length === 0, 'no PUBLISHED notification may appear before real activation', failures);
  check(learning.notificationRows.some((row) => row.state === 'RESULT' && row.published === 'false'
    && row.text.includes('candidate validat, nu publicat')),
  'RESULT notification must be labeled exactly candidate validat, nu publicat with data-published=false', failures);
  check(!learning.notificationText.includes('profil publicat'),
    'pre-activation notification text must not say profile published', failures);
  check(learning.explanation && learning.explanation.status === 'CHANGED'
    && learning.explanation.versionId === learning.outcomeVersionId
    && learning.explanation.change && learning.explanation.change.key === 'speed_delta_urban',
  'real explanation must record the consumed key and version', failures);
  check(learning.globalAdds.window === 0 && learning.globalAdds.document === 0,
    'learning submission/notification sync must add zero global listeners', failures);

  const learnedVersionId = learning.outcomeVersionId;
  const learningApplied = await waitUntilExpression(`(() => {
    const loop = window.sim.learning.loop;
    const last = loop.getLastPublication();
    const fleet = window.sim.learning.activation;
    if (!last || last.versionId !== ${JSON.stringify(learnedVersionId)}) return null;
    const applied = window.sim.learning.barrier.getState().activeVersionId === ${JSON.stringify(learnedVersionId)};
    if (!applied) return null;
    const notifications = document.getElementById('learning-notifications');
    const rows = notifications ? [...notifications.children].map((node) => ({
      state: node.getAttribute('data-state'),
      published: node.getAttribute('data-published'),
      text: node.textContent,
    })) : [];
    if (!rows.some((row) => row.state === 'PUBLISHED' && row.published === 'true')) return null;
    return {
      lastPublication: last,
      appliedPublications: loop.getState().appliedPublications,
      notificationRows: rows,
      baseVersion: window.sim.learning.barrier.getState().baseVersionId,
      activeVersion: window.sim.learning.barrier.getState().activeVersionId,
      epoch: window.sim.learning.barrier.getState().learningEpoch,
    };
  })()`);
  check(Boolean(learningApplied), 'real APPLIED activation must yield a PUBLISHED notification with data-published=true', failures);
  if (learningApplied) {
    check(learningApplied.lastPublication.published === true
      && learningApplied.lastPublication.versionId === learnedVersionId,
    'PUBLISHED state must come from a real applied activation payload', failures);
    check(learningApplied.notificationRows.some((row) => row.state === 'PUBLISHED'
      && row.published === 'true' && row.text.includes('profil publicat') && row.text.includes(learnedVersionId)),
    'PUBLISHED notification row must expose the real version id', failures);
    check(learningApplied.baseVersion === learnedVersionId && learningApplied.activeVersion === learnedVersionId
      && learningApplied.epoch === 0,
    'applied learning activation must adopt the base without rotating the epoch', failures);
  }

  // Reopen the panel: explanations show the consumed keys/values from the real snapshot.
  await pressKey('F2', 'F2', 113);
  const explanationView = await waitUntilExpression(`(() => {
    const active = window.sim.panels.active;
    if (!active || active.id !== 'learning') return null;
    const explanations = document.getElementById('learning-explanations');
    const text = explanations ? explanations.textContent : '';
    const first = document.getElementById('learning-explanation-0');
    return {
      open: window.sim.learningPanel.panel.isOpen,
      status: explanations ? explanations.getAttribute('data-frame-status') : null,
      versionId: explanations ? explanations.getAttribute('data-frame-version-id') : null,
      text,
      publishedAttr: first ? first.getAttribute('data-published') : null,
      versionAttr: first ? first.getAttribute('data-version-id') : null,
      activeVersion: document.getElementById('learning-active-version').textContent,
      historyRows: document.getElementById('learning-history').children.length,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(Boolean(explanationView), 'reopened F2 panel must render the learning explanations', failures);
  if (explanationView) {
    const expectedExplanation = learning.explanation;
    check(explanationView.status === 'CHANGED' && explanationView.versionId === learnedVersionId,
      'explanations frame must show the real CHANGED version', failures);
    check(explanationView.text.includes(expectedExplanation.change.key)
      && explanationView.text.includes(`${expectedExplanation.change.previousValue} m/s`)
      && explanationView.text.includes(`${expectedExplanation.change.nextValue} m/s`)
      && explanationView.text.includes(expectedExplanation.change.contexts[0])
      && explanationView.text.includes(expectedExplanation.change.sourceSegments[0]),
    'explanations must use consumed keys, values, contexts and source segments', failures);
    check(explanationView.text.includes('episode') && explanationView.text.includes(expectedExplanation.change.confidence),
      'explanations must show evidence count and confidence state', failures);
    check(!explanationView.text.includes('profil publicat'), 'explanations must never claim publication', failures);
    check(explanationView.publishedAttr === 'false' && explanationView.versionAttr === learnedVersionId,
      'explanation rows must stay data-published=false with their real version id', failures);
    check(explanationView.activeVersion === learnedVersionId && explanationView.historyRows >= 2,
      'panel must show the adopted active version and chained history', failures);
    check(explanationView.globalAdds.window === 0 && explanationView.globalAdds.document === 0,
      'explanation rendering must add zero global listeners', failures);
  }

  // MANUAL_TUNING sliders: no-diff, cancel, staged apply + confirmation.
  const noDiff = await evaluate(`(() => {
    const versionsBefore = window.sim.learning.store.listVersions().length;
    document.getElementById('learning-manual-apply').click();
    const confirming = document.getElementById('learning-manual-apply').getAttribute('data-confirming');
    const confirmText = document.getElementById('learning-manual-apply').textContent;
    const confirmStatus = window.sim.learningPanel.panel.status.textContent;
    document.getElementById('learning-manual-apply').click();
    return {
      confirming,
      confirmText,
      confirmStatus,
      status: window.sim.learningPanel.panel.status.textContent,
      last: window.sim.learningUi.getLastManualResult(),
      versionsBefore,
      versionsAfter: window.sim.learning.store.listVersions().length,
    };
  })()`);
  check(noDiff.confirming === 'true' && /Confirm MANUAL_TUNING version/.test(noDiff.confirmText),
    'manual tuning apply must require an explicit confirmation step', failures);
  check(/no evidence and no XP/.test(noDiff.confirmStatus), 'manual confirmation must warn about no evidence and no XP', failures);
  check(noDiff.last && noDiff.last.status === 'NO_DIFFERENCES' && noDiff.last.ok === false
    && noDiff.versionsAfter === noDiff.versionsBefore,
  'zero-difference manual apply must refuse NO_DIFFERENCES without creating a version', failures);
  check(/NO_DIFFERENCES/.test(noDiff.status), 'manual apply refusal code must surface in the status line', failures);

  const cancelNoDiff = await evaluate(`(() => {
    const versionsBefore = window.sim.learning.store.listVersions().length;
    document.getElementById('learning-manual-cancel').click();
    return {
      status: window.sim.learningPanel.panel.status.textContent,
      last: window.sim.learningUi.getLastManualResult(),
      versionsBefore,
      versionsAfter: window.sim.learning.store.listVersions().length,
    };
  })()`);
  check(cancelNoDiff.last && cancelNoDiff.last.code === 'CANCEL_WITHOUT_DIFFERENCES'
    && /CANCEL_WITHOUT_DIFFERENCES/.test(cancelNoDiff.status)
    && cancelNoDiff.versionsAfter === cancelNoDiff.versionsBefore,
  'cancel without differences must refuse CANCEL_WITHOUT_DIFFERENCES and create no version', failures);

  const stagedAndCancelled = await evaluate(`(() => {
    const slider = document.getElementById('learning-slider-speed_delta_urban');
    slider.value = '2.5';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    const draft = window.sim.learningUi.getActiveDraft();
    const draftResult = window.sim.learningUi.getLastManualResult();
    const valueText = document.getElementById('learning-slider-value-speed_delta_urban').textContent;
    const versionsBeforeCancel = window.sim.learning.store.listVersions().length;
    document.getElementById('learning-manual-cancel').click();
    return {
      draftBaseVersionId: draft ? draft.baseVersionId : null,
      draftValue: draft ? draft.values.speed_delta_urban : null,
      draftResultCode: draftResult ? draftResult.code : null,
      draftResultStatus: draftResult ? draftResult.status : null,
      draftResultXpDelta: draftResult ? draftResult.xpDelta : null,
      draftResultEvidenceWrites: draftResult ? draftResult.evidenceWrites : null,
      valueText,
      cancelStatus: window.sim.learningPanel.panel.status.textContent,
      cancelResult: window.sim.learningUi.getLastManualResult(),
      activeDraftAfterCancel: window.sim.learningUi.getActiveDraft(),
      versionsBeforeCancel,
      versionsAfterCancel: window.sim.learning.store.listVersions().length,
    };
  })()`);
  check(stagedAndCancelled.draftBaseVersionId === learnedVersionId && stagedAndCancelled.draftValue === 2.5,
    'slider input must stage an immutable draft bound to the current base version', failures);
  check(stagedAndCancelled.draftResultStatus === 'DRAFT' && stagedAndCancelled.draftResultXpDelta === 0
    && stagedAndCancelled.draftResultEvidenceWrites === 0,
  'staging a slider must not grant XP or write evidence', failures);
  check(stagedAndCancelled.valueText.includes('2.5') && stagedAndCancelled.cancelResult
    && stagedAndCancelled.cancelResult.status === 'CANCELLED'
    && /CANCELLED/.test(stagedAndCancelled.cancelStatus)
    && stagedAndCancelled.activeDraftAfterCancel === null
    && stagedAndCancelled.versionsAfterCancel === stagedAndCancelled.versionsBeforeCancel,
  'cancelling a changed draft must clear it and create no version', failures);

  const manualApplied = await evaluate(`(() => {
    const slider = document.getElementById('learning-slider-speed_delta_urban');
    slider.value = '3';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    const versionsBefore = window.sim.learning.store.listVersions().length;
    document.getElementById('learning-manual-apply').click();
    document.getElementById('learning-manual-apply').click();
    const last = window.sim.learningUi.getLastManualResult();
    const version = last && last.versionId ? window.sim.learning.store.getVersion(last.versionId) : null;
    return {
      status: window.sim.learningPanel.panel.status.textContent,
      last,
      versionsBefore,
      versionsAfter: window.sim.learning.store.listVersions().length,
      version: version ? {
        versionId: version.versionId,
        profileId: version.profileId,
        parentVersionId: version.parentVersionId,
        origin: version.provenance.origin,
        operation: version.provenance.operation,
        originValue: version.delta && version.delta.changes && version.delta.changes[0]
          ? version.delta.changes[0].origin : null,
        key: version.delta && version.delta.changes && version.delta.changes[0]
          ? version.delta.changes[0].key : null,
        oldValue: version.delta && version.delta.changes && version.delta.changes[0]
          ? version.delta.changes[0].oldValue : null,
        newValue: version.delta && version.delta.changes && version.delta.changes[0]
          ? version.delta.changes[0].newValue : null,
        evidence: version.delta && version.delta.changes && version.delta.changes[0]
          ? version.delta.changes[0].evidence : 'MISSING',
        observationKeys: JSON.stringify(version).match(/observations|observationCount|observedValues/g) || [],
      } : null,
      pending: window.sim.learning.manualTuning.getPendingApply(),
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(manualApplied.last && manualApplied.last.status === 'PENDING' && manualApplied.last.ok === true,
    'confirmed slider apply must create a pending MANUAL_TUNING version', failures);
  check(manualApplied.last.xpGranted === 0 && manualApplied.last.xpDelta === 0
    && manualApplied.last.missionsCompleted === 0 && manualApplied.last.learningJobsCreated === 0
    && manualApplied.last.xpGranted === 0 && manualApplied.last.evidenceWrites === 0
    && manualApplied.last.observationEntries === 0 && manualApplied.last.progressionCalls === 0,
  'MANUAL_TUNING apply must report zero side effects (no XP/evidence/jobs)', failures);
  check(manualApplied.versionsAfter === manualApplied.versionsBefore + 1,
    'MANUAL_TUNING apply must create exactly one immutable version', failures);
  check(manualApplied.version && manualApplied.version.origin === 'MANUAL_TUNING'
    && manualApplied.version.operation === 'MANUAL_TUNING'
    && manualApplied.version.originValue === 'MANUAL_TUNING'
    && manualApplied.version.key === 'speed_delta_urban'
    && manualApplied.version.newValue === 3
    && manualApplied.version.evidence === null
    && manualApplied.version.observationKeys.length === 0,
  'MANUAL_TUNING version must carry MANUAL_TUNING provenance and no evidence/observations', failures);
  check(/PENDING/.test(manualApplied.status), 'manual apply PENDING status must surface', failures);
  check(manualApplied.pending && manualApplied.pending.resolveAtTick > 0,
    'manual apply must start the two-call epoch barrier at the next tick', failures);

  const manualVersionId = manualApplied.last.versionId;
  // The simulation is paused while the modal dialog is open; close it so the
  // barrier and activation resolve on the next real 120 Hz ticks.
  await pressKey('Escape', 'Escape', 27);
  const manualResolved = await waitUntilExpression(`(() => {
    const barrier = window.sim.learning.barrier;
    const loop = window.sim.learning.loop;
    if (barrier.getState().activeVersionId !== ${JSON.stringify(manualVersionId)}) return null;
    const last = loop.getLastPublication();
    if (!last || last.versionId !== ${JSON.stringify(manualVersionId)}) return null;
    return {
      state: barrier.getState(),
      lastPublication: last,
      appliedPublications: loop.getState().appliedPublications,
      vehicles: window.sim.learning.activation.getLastAppliedTarget(),
      lastManual: window.sim.learningUi.getLastManualResult(),
    };
  })()`);
  check(Boolean(manualResolved), 'manual tuning apply must commit and activate at the tick boundary', failures);
  if (manualResolved) {
    check(manualResolved.state.learningEpoch === 1 && manualResolved.lastPublication.versionId === manualVersionId,
      'manual tuning must rotate the learning epoch once and publish the real version', failures);
    check(manualResolved.lastManual && manualResolved.lastManual.status === 'APPLIED'
      && manualResolved.lastManual.evidenceWrites === 0
      && manualResolved.lastManual.observationEntries === 0
      && manualResolved.lastManual.xpDelta === 0
      && manualResolved.lastManual.progressionCalls === 0,
    'resolved manual apply must keep side-effect counters at zero', failures);
  }

  // Stale-base refusal: stage a draft, restore an older version, then apply.
  await pressKey('F2', 'F2', 113);
  await waitUntilExpression(`window.sim.panels.active && window.sim.panels.active.id === 'learning' ? true : null`);
  const staleStage = await evaluate(`(() => {
    const slider = document.getElementById('learning-slider-speed_delta_urban');
    slider.value = '4';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    const draft = window.sim.learningUi.getActiveDraft();
    const restoreButton = document.querySelector('[data-learning-restore="true"]');
    restoreButton.click();
    const confirmText = restoreButton.textContent;
    const confirmStatus = window.sim.learningPanel.panel.status.textContent;
    restoreButton.click();
    return {
      draftBaseVersionId: draft ? draft.baseVersionId : null,
      confirmText,
      confirmStatus,
      status: window.sim.learningPanel.panel.status.textContent,
      last: window.sim.learningUi.getLastProfileResult(),
    };
  })()`);
  check(staleStage.draftBaseVersionId === manualVersionId, 'stale draft must bind to the current manual base', failures);
  check(/Confirm restore/.test(staleStage.confirmText) && /CONFIRM RESTORE/.test(staleStage.confirmStatus)
    && /XP, missions and progression are untouched/.test(staleStage.confirmStatus),
  'restore must require confirmation with the progression warning', failures);
  check(staleStage.last && staleStage.last.status === 'PENDING' && staleStage.last.progressionCalls === 0,
    'confirmed restore must start a pending barrier with zero progression calls', failures);

  await pressKey('Escape', 'Escape', 27);
  const restoredBase = await waitUntilExpression(`(() => {
    const barrier = window.sim.learning.barrier;
    const loop = window.sim.learning.loop;
    const state = barrier.getState();
    if (state.activeVersionId !== 'profile-academy-local-v1' || state.learningEpoch !== 2) return null;
    const publication = loop.getLastPublication();
    if (!publication || publication.versionId !== 'profile-academy-local-v1') return null;
    return { state, publication, lastProfile: window.sim.learningUi.getLastProfileResult() };
  })()`);
  check(Boolean(restoredBase), 'restore barrier must commit at tick+1 and activate the old version', failures);
  if (restoredBase) {
    check(restoredBase.lastProfile && restoredBase.lastProfile.status === 'COMMITTED'
      && restoredBase.lastProfile.progressionCalls === 0
      && restoredBase.lastProfile.progressionCalls === 0,
    'restore commit must report zero progression calls', failures);
  }

  await pressKey('F2', 'F2', 113);
  await waitUntilExpression(`window.sim.panels.active && window.sim.panels.active.id === 'learning' ? true : null`);
  const staleApply = await evaluate(`(() => {
    const draftBaseBefore = document.getElementById('learning-draft-base') ? document.getElementById('learning-draft-base').textContent : '';
    const versionsBefore = window.sim.learning.store.listVersions().length;
    document.getElementById('learning-manual-apply').click();
    document.getElementById('learning-manual-apply').click();
    const last = window.sim.learningUi.getLastManualResult();
    const status = window.sim.learningPanel.panel.status.textContent;
    document.getElementById('learning-manual-cancel').click();
    return {
      draftBaseBefore,
      versionsBefore,
      versionsAfter: window.sim.learning.store.listVersions().length,
      last,
      status,
      cancelStatus: window.sim.learningPanel.panel.status.textContent,
      activeDraftAfterCancel: window.sim.learningUi.getActiveDraft(),
    };
  })()`);
  check(/STALE/.test(staleApply.draftBaseBefore), 'panel must show the stale draft binding hint', failures);
  check(staleApply.last && staleApply.last.code === 'STALE_BASE' && staleApply.last.status === 'STALE_BASE'
    && staleApply.last.versionCreated === false && staleApply.last.xpDelta === 0
    && staleApply.last.evidenceWrites === 0 && staleApply.last.progressionCalls === 0
    && staleApply.versionsAfter === staleApply.versionsBefore,
  'stale draft apply must refuse STALE_BASE without creating a version or side effects', failures);
  check(/STALE_BASE/.test(staleApply.status), 'STALE_BASE refusal code must surface in the panel status', failures);
  check(/CANCELLED/.test(staleApply.cancelStatus) && staleApply.activeDraftAfterCancel === null,
    'a stale draft with differences can still be cancelled cleanly', failures);

  const restoreActive = await evaluate(`(() => {
    const button = document.querySelector('[data-learning-restore="true"]');
    button.click();
    button.click();
    return {
      status: window.sim.learningPanel.panel.status.textContent,
      last: window.sim.learningUi.getLastProfileResult(),
      panelEpoch: document.getElementById('learning-learning-epoch').textContent,
    };
  })()`);
  check(restoreActive.last && restoreActive.last.status === 'ALREADY_ACTIVE'
    && restoreActive.last.progressionCalls === 0
    && /ALREADY_ACTIVE/.test(restoreActive.status),
  'restoring the already-active version must surface ALREADY_ACTIVE no-op with zero progression calls', failures);

  const resetAlready = await evaluate(`(() => {
    document.getElementById('learning-reset-style').click();
    const confirmStatus = window.sim.learningPanel.panel.status.textContent;
    document.getElementById('learning-reset-style').click();
    return {
      confirmStatus,
      status: window.sim.learningPanel.panel.status.textContent,
      last: window.sim.learningUi.getLastProfileResult(),
    };
  })()`);
  check(/without creating a learned version/.test(resetAlready.confirmStatus)
    && /XP, missions and progression are untouched/.test(resetAlready.confirmStatus),
  'reset style confirmation must state no new version and untouched progression', failures);
  check(resetAlready.last && resetAlready.last.status === 'ALREADY_ACTIVE'
    && resetAlready.last.progressionCalls === 0 && /ALREADY_ACTIVE/.test(resetAlready.status),
  'reset style on the active base must refuse ALREADY_ACTIVE with zero progression calls', failures);

  // Reset style success: create a new manual version, then reset to base.
  const secondManual = await evaluate(`(() => {
    const slider = document.getElementById('learning-slider-speed_delta_urban');
    slider.value = '1.5';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('learning-manual-apply').click();
    document.getElementById('learning-manual-apply').click();
    return window.sim.learningUi.getLastManualResult();
  })()`);
  check(secondManual && secondManual.status === 'PENDING' && Boolean(secondManual.versionId),
    'second manual tuning version must become pending', failures);
  const secondVersionId = secondManual.versionId;
  await pressKey('Escape', 'Escape', 27);
  const secondApplied = await waitUntilExpression(`(() => {
    const state = window.sim.learning.barrier.getState();
    const publication = window.sim.learning.loop.getLastPublication();
    if (state.activeVersionId !== ${JSON.stringify(secondVersionId)}) return null;
    if (!publication || publication.versionId !== ${JSON.stringify(secondVersionId)}) return null;
    return { state, publication };
  })()`);
  check(Boolean(secondApplied) && secondApplied.state.learningEpoch === 3,
    'second manual tuning version must commit and activate', failures);

  await pressKey('F2', 'F2', 113);
  await waitUntilExpression(`window.sim.panels.active && window.sim.panels.active.id === 'learning' ? true : null`);
  const resetRequested = await evaluate(`(() => {
    const historyBefore = window.sim.learning.store.listVersions().map((version) => version.versionId + ':' + version.checksum);
    const versionsBefore = historyBefore.length;
    document.getElementById('learning-reset-style').click();
    document.getElementById('learning-reset-style').click();
    return {
      versionsBefore,
      historyBefore,
      status: window.sim.learningPanel.panel.status.textContent,
      last: window.sim.learningUi.getLastProfileResult(),
    };
  })()`);
  check(resetRequested.last && resetRequested.last.status === 'PENDING'
    && resetRequested.last.path === 'RESET_STYLE' && resetRequested.last.progressionCalls === 0,
  'confirmed reset style must start a RESTORE barrier with zero progression calls', failures);
  await pressKey('Escape', 'Escape', 27);
  const resetCommitted = await waitUntilExpression(`(() => {
    const state = window.sim.learning.barrier.getState();
    const publication = window.sim.learning.loop.getLastPublication();
    if (state.activeVersionId !== 'profile-academy-local-v1' || state.learningEpoch !== 4) return null;
    if (!publication || publication.versionId !== 'profile-academy-local-v1') return null;
    const versions = window.sim.learning.store.listVersions();
    return {
      state,
      publication,
      versions: versions.map((version) => version.versionId + ':' + version.checksum),
      last: window.sim.learningUi.getLastProfileResult(),
    };
  })()`);
  check(Boolean(resetCommitted), 'reset style must commit and activate the base version at the next tick', failures);
  if (resetCommitted) {
    check(resetCommitted.last && resetCommitted.last.status === 'COMMITTED'
      && resetCommitted.last.path === 'RESET_STYLE' && resetCommitted.last.storeEffect === 'NONE'
      && resetCommitted.last.progressionCalls === 0,
    'reset style commit must report zero progression calls and no store effect', failures);
    check(JSON.stringify(resetCommitted.versions) === JSON.stringify(resetRequested.historyBefore),
      'reset style must not create or mutate profile history/checksums', failures);
  }

  // New profile: confirmed, real base creation and host-pinned activation switch.
  await pressKey('F2', 'F2', 113);
  await waitUntilExpression(`window.sim.panels.active && window.sim.panels.active.id === 'learning' ? true : null`);
  const newProfileRequested = await evaluate(`(() => {
    const oldVersions = window.sim.learning.store.listVersions('profile-academy-local')
      .map((version) => version.versionId + ':' + version.checksum);
    const input = document.getElementById('learning-new-profile-id');
    input.value = 'profile-uc-probe';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('learning-new-profile').click();
    const confirmStatus = window.sim.learningPanel.panel.status.textContent;
    document.getElementById('learning-new-profile').click();
    const last = window.sim.learningUi.getLastProfileResult();
    const newVersion = last && last.versionId ? window.sim.learning.store.getVersion(last.versionId) : null;
    return {
      oldVersions,
      confirmStatus,
      status: window.sim.learningPanel.panel.status.textContent,
      last,
      newVersion: newVersion ? {
        versionId: newVersion.versionId,
        profileId: newVersion.profileId,
        parentVersionId: newVersion.parentVersionId,
        depth: newVersion.depth,
        origin: newVersion.provenance.origin,
        parameterCount: Object.keys(newVersion.parameters).length,
      } : null,
      oldVersionsAfter: window.sim.learning.store.listVersions('profile-academy-local')
        .map((version) => version.versionId + ':' + version.checksum),
    };
  })()`);
  check(/CONFIRM NEWPROFILE/.test(newProfileRequested.confirmStatus)
    && /Existing profile histories stay untouched/.test(newProfileRequested.confirmStatus)
    && /XP, missions and progression are untouched/.test(newProfileRequested.confirmStatus),
  'new profile confirmation must explain new base and untouched histories/progression', failures);
  check(newProfileRequested.last && newProfileRequested.last.status === 'PENDING'
    && newProfileRequested.last.profileId === 'profile-uc-probe'
    && newProfileRequested.last.progressionCalls === 0,
  'confirmed new profile must create a pending barrier for the new profile base', failures);
  check(newProfileRequested.newVersion && newProfileRequested.newVersion.profileId === 'profile-uc-probe'
    && newProfileRequested.newVersion.parentVersionId === null
    && newProfileRequested.newVersion.depth === 0
    && newProfileRequested.newVersion.origin === 'BASE'
    && newProfileRequested.newVersion.parameterCount === 24
    && JSON.stringify(newProfileRequested.oldVersions) === JSON.stringify(newProfileRequested.oldVersionsAfter),
  'new profile must create one immutable catalog-default base without touching old history', failures);
  const newVersionId = newProfileRequested.last.versionId;
  await pressKey('Escape', 'Escape', 27);
  const newProfileCommitted = await waitUntilExpression(`(() => {
    const state = window.sim.learning.barrier.getState();
    const loop = window.sim.learning.loop;
    if (state.profileId !== 'profile-uc-probe' || state.activeVersionId !== ${JSON.stringify(newVersionId)}) return null;
    const publication = loop.getLastPublication();
    if (!publication || publication.versionId !== ${JSON.stringify(newVersionId)}) return null;
    return {
      state,
      publication,
      context: loop.getContext(),
      activationProfile: window.sim.learning.activation.profileId,
      last: window.sim.learningUi.getLastProfileResult(),
    };
  })()`);
  check(Boolean(newProfileCommitted), 'new profile barrier must commit and activate the new base', failures);
  if (newProfileCommitted) {
    check(newProfileCommitted.state.learningEpoch === 5
      && newProfileCommitted.last && newProfileCommitted.last.status === 'COMMITTED'
      && newProfileCommitted.last.progressionCalls === 0
      && newProfileCommitted.activationProfile === 'profile-uc-probe'
      && newProfileCommitted.context.profileId === 'profile-uc-probe'
      && newProfileCommitted.context.baseVersionId === newVersionId,
    'new profile switch must rotate the epoch once, re-pin activation and keep progression untouched', failures);
  }

  // Reopen and verify the new profile read model plus real duplicate-request refusal.
  await pressKey('F2', 'F2', 113);
  const newProfileView = await waitUntilExpression(`(() => {
    const active = window.sim.panels.active;
    if (!active || active.id !== 'learning') return null;
    return {
      profileId: document.getElementById('learning-profile-id').textContent,
      activeVersion: document.getElementById('learning-active-version').textContent,
      baseVersion: document.getElementById('learning-base-version').textContent,
      historyRows: document.getElementById('learning-history').children.length,
      historyText: document.getElementById('learning-history').textContent,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(Boolean(newProfileView), 'reopened panel must render the new profile read model', failures);
  if (newProfileView) {
    check(newProfileView.profileId === 'profile-uc-probe'
      && newProfileView.activeVersion === newVersionId
      && newProfileView.baseVersion === newVersionId
      && newProfileView.historyRows === 1
      && /\(base\)/.test(newProfileView.historyText),
    'new profile panel must show the real profile id, base version and single history row', failures);
    check(newProfileView.globalAdds.window === 0 && newProfileView.globalAdds.document === 0,
      'new profile panel rendering must add zero global listeners', failures);
  }

  const newProfileRefusals = await evaluate(`(() => {
    const input = document.getElementById('learning-new-profile-id');
    const versionsBefore = window.sim.learning.store.listVersions().length;
    input.value = 'profile-uc-probe';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('learning-new-profile').click();
    document.getElementById('learning-new-profile').click();
    const replay = {
      status: window.sim.learningPanel.panel.status.textContent,
      last: window.sim.learningUi.getLastProfileResult(),
    };
    input.value = 'profile-academy-local';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('learning-new-profile').click();
    document.getElementById('learning-new-profile').click();
    const pinned = {
      status: window.sim.learningPanel.panel.status.textContent,
      last: window.sim.learningUi.getLastProfileResult(),
    };
    return {
      replay,
      pinned,
      versionsBefore,
      versionsAfter: window.sim.learning.store.listVersions().length,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(newProfileRefusals.replay.last && newProfileRefusals.replay.last.status === 'ALREADY_ACTIVE'
    && newProfileRefusals.replay.last.progressionCalls === 0
    && /ALREADY_ACTIVE/.test(newProfileRefusals.replay.status),
  'replaying the committed new-profile request must surface real ALREADY_ACTIVE', failures);
  check(newProfileRefusals.pinned.last && newProfileRefusals.pinned.last.ok === false
    && newProfileRefusals.pinned.last.code === 'HOST_PINNED_BARRIER_REQUIRED'
    && newProfileRefusals.pinned.last.progressionCalls === 0
    && /HOST_PINNED_BARRIER_REQUIRED/.test(newProfileRefusals.pinned.status),
  'switching to another existing profile must surface HOST_PINNED_BARRIER_REQUIRED', failures);
  check(newProfileRefusals.versionsAfter === newProfileRefusals.versionsBefore,
    'refused new-profile requests must not write versions', failures);
  check(newProfileRefusals.globalAdds.window === 0 && newProfileRefusals.globalAdds.document === 0,
    'profile refusals must add zero global listeners', failures);

  await pressKey('Escape', 'Escape', 27);
  await sleep(100);
  const finalState = await evaluate(`(() => {
    const panel = window.sim.learningPanel.panel;
    const closed = panel.refresh(9999);
    const loops = window.sim.learning.loop.stats();
    const data = window.sim.data();
    const serviceStats = window.sim.learningUi.stats();
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      closedCode: closed.code,
      closedReads: closed.reads,
      closedRenders: closed.renders,
      frames: data.frames,
      tick: data.tick,
      appliedPublications: loops.appliedPublications,
      lastPublication: window.sim.learning.loop.getLastPublication(),
      lastProfile: window.sim.learningUi.getLastProfileResult(),
      lastManual: window.sim.learningUi.getLastManualResult(),
      serviceStats,
      notificationsStats: window.sim.learningNotifications.stats(),
      globalAdds: { ...window.__probe.globalAdds },
      penaltyWording: /\\bpenalt|pierdere|penaliz|XP loss/i.test(document.getElementById('learning-notifications').textContent),
    };
  })()`);
  check(finalState.open === false && finalState.paused === false, 'final Escape must close and unpause', failures);
  check(finalState.closedCode === 'SKIPPED_CLOSED' && finalState.closedReads === 0 && finalState.closedRenders === 0,
    'final closed learning panel must return SKIPPED_CLOSED with zero reads/renders', failures);
  check(finalState.frames > ready.frames, 'simulation frames must keep advancing after the probe flow', failures);
  check(finalState.serviceStats.progressionCalls === 0 && finalState.serviceStats.xpDelta === 0
    && finalState.serviceStats.evidenceWrites === 0 && finalState.serviceStats.observationEntries === 0,
  'learning/profile service side-effect counters must stay zero', failures);
  check(finalState.notificationsStats.keyListeners === 0 && finalState.notificationsStats.globalListeners === 0,
    'notification view must hold zero keyboard/global listeners', failures);
  check(finalState.globalAdds.window === 0 && finalState.globalAdds.document === 0,
    'the whole learning UI flow must add zero global listeners', failures);

  await evaluate(`(() => {
    window.addEventListener = window.__probe ? window.__probe.origWindowAdd : window.addEventListener;
    document.addEventListener = window.__probe ? window.__probe.origDocumentAdd : document.addEventListener;
  })()`).catch(() => {});

  const result = {
    ready,
    initial,
    opened,
    trapped,
    closed,
    learning: {
      submittedStatus: learning.submittedStatus,
      outcomeStatus: learning.outcomeStatus,
      outcomeVersionId: learning.outcomeVersionId,
      appliedPublications: learning.appliedPublications,
      lastPublication: learning.lastPublication,
      pendingCommand: learning.pendingCommand,
      notificationRows: learning.notificationRows,
    },
    learningApplied,
    explanationView,
    noDiff: {
      confirming: noDiff.confirming,
      confirmText: noDiff.confirmText,
      status: noDiff.status,
      lastStatus: noDiff.last ? noDiff.last.status : null,
      code: noDiff.last ? noDiff.last.code : null,
      versionsUnchanged: noDiff.versionsAfter === noDiff.versionsBefore,
    },
    cancelNoDiff: {
      status: cancelNoDiff.status,
      code: cancelNoDiff.last ? cancelNoDiff.last.code : null,
      versionsUnchanged: cancelNoDiff.versionsAfter === cancelNoDiff.versionsBefore,
    },
    stagedAndCancelled: {
      draftBaseVersionId: stagedAndCancelled.draftBaseVersionId,
      draftValue: stagedAndCancelled.draftValue,
      draftResultCode: stagedAndCancelled.draftResultCode,
      draftResultStatus: stagedAndCancelled.draftResultStatus,
      valueText: stagedAndCancelled.valueText,
      cancelStatus: stagedAndCancelled.cancelStatus,
      activeDraftAfterCancel: stagedAndCancelled.activeDraftAfterCancel,
      versionsUnchanged: stagedAndCancelled.versionsAfterCancel === stagedAndCancelled.versionsBeforeCancel,
    },
    manualApplied: {
      status: manualApplied.status,
      lastStatus: manualApplied.last ? manualApplied.last.status : null,
      versionId: manualVersionId,
      versionsDelta: manualApplied.versionsAfter - manualApplied.versionsBefore,
      version: manualApplied.version,
      pending: manualApplied.pending,
    },
    manualResolved,
    staleStage,
    restoredBase,
    staleApply,
    restoreActive,
    resetAlready,
    secondApplied,
    resetRequested: {
      versionsBefore: resetRequested.versionsBefore,
      status: resetRequested.status,
      lastStatus: resetRequested.last ? resetRequested.last.status : null,
      path: resetRequested.last ? resetRequested.last.path : null,
    },
    resetCommitted,
    newProfileRequested: {
      confirmStatus: newProfileRequested.confirmStatus,
      status: newProfileRequested.status,
      lastStatus: newProfileRequested.last ? newProfileRequested.last.status : null,
      versionId: newVersionId,
      newVersion: newProfileRequested.newVersion,
      oldHistoryUnchanged: JSON.stringify(newProfileRequested.oldVersions) === JSON.stringify(newProfileRequested.oldVersionsAfter),
    },
    newProfileCommitted,
    newProfileView,
    newProfileRefusals: {
      replayStatus: newProfileRefusals.replay.last ? newProfileRefusals.replay.last.status : null,
      pinnedStatus: newProfileRefusals.pinned.last ? newProfileRefusals.pinned.last.code : null,
      versionsUnchanged: newProfileRefusals.versionsAfter === newProfileRefusals.versionsBefore,
    },
    finalState,
    failures,
  };
  console.log('learning UI probe:', JSON.stringify(result, null, 2));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 3).join(' | '));
  if (errors.length) console.error('console errors:', errors.slice(0, 5).join(' | '));

  if (!failures.length && !errors.length) {
    console.log('✓ learning/profile UI browser probe passed');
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
