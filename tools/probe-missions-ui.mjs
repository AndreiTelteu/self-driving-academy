#!/usr/bin/env node
/**
 * Headless browser probe for the missions/tutorial/daily/progress/challenge
 * panels (PBI 350).
 *
 * Starts the static server, opens `/?test` in headless Chrome via the DevTools
 * protocol and verifies the real browser composition:
 *   - F4 opens the accessible single missions/progress dialog; closed panel
 *     does zero reads/renders, focus trap/Escape restore work, open refresh is
 *     throttled to <=10 Hz and zero global window/document listeners are added;
 *   - campaign and tutorial buttons send real intents and surface real
 *     STARTED/REPLAYED refusals (STAGE_LOCKED, INSTANCE_ALREADY_ACTIVE,
 *     TUTORIAL_*), with real settlement/XP read models afterwards;
 *   - daily claim sends the real credit port, shows granted/duplicate results
 *     and never adds XP twice; progress renders real balance/level/history;
 *   - challenge request/accept/duplicate/retry/decline/toggle/continue actions
 *     drive the real challenge director, show real refusals/duplicates and
 *     the real reaction/XP statement with zero XP change on decline/failure;
 *   - every dialog button is native type=button, progress bars are semantic,
 *     mission rows expose data-state/data-attempt-state/data-failure/data-replay,
 *     text never promises lost XP, penalties or ungranted rewards and the live
 *     game keeps advancing without console errors.
 *
 *   node tools/probe-missions-ui.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-missions-ui.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_PORT || 5208);
const DEBUG_PORT = Number(process.env.PROBE_DEBUG_PORT || 9341);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-missions-probe-'));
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
    await sleep(40);
  };
  const waitForSim = async (timeoutMs = 120000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (errors.length) return null;
      const ready = await evaluate(`(() => {
        if (!window.sim || !window.sim.missionsPanel || !window.sim.missions) return null;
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
    throw new Error('Game did not reach a ready first frame with the missions UI');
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
    const panel = window.sim.missionsPanel.panel;
    const closed = panel.refresh(0);
    const campaign = window.sim.missions.campaign.readModel();
    const daily = window.sim.missions.daily.readModel();
    const progress = window.sim.missions.progress.readModel();
    return {
      closedCode: closed.code,
      closedReads: closed.reads,
      closedRenders: closed.renders,
      panelReads: panel.stats().reads,
      panelRenders: panel.stats().renders,
      serviceReads: window.sim.missionsUi.stats().reads,
      hotkey: window.sim.missions.hotkey,
      campaignStages: campaign.stages.length,
      campaignDefinitionVersion: campaign.definitionVersion,
      dailyRows: daily.rows.length,
      dailyDate: daily.set ? daily.set.dailyDate : null,
      dailyTimezone: daily.calendarTimeZone,
      dailyOffset: daily.utcOffsetMinutes,
      dailyResetAtMs: daily.resetAtMs,
      dailyState: daily.dayState,
      progressLevel: progress.level,
      progressBalance: progress.balanceMicroXp,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(initial.closedCode === 'SKIPPED_CLOSED' && initial.closedReads === 0 && initial.closedRenders === 0,
    'closed missions panel must do zero reads/renders', failures);
  check(initial.panelReads === 0 && initial.panelRenders === 0 && initial.serviceReads === 0,
    'closed missions panel must not call the service read', failures);
  check(initial.hotkey === 'F4', 'missions panel hotkey must be documented as F4', failures);
  check(initial.campaignStages === 8 && initial.campaignDefinitionVersion === 1,
    'live campaign composition must expose 8 real stages at definition version 1', failures);
  check(initial.dailyRows === 3 && typeof initial.dailyDate === 'string'
    && typeof initial.dailyTimezone === 'string' && initial.dailyTimezone.length > 0
    && Number.isInteger(initial.dailyOffset) && Number.isInteger(initial.dailyResetAtMs),
  'live daily composition must generate 3 real rows with timezone/offset/reset', failures);
  check(initial.progressLevel === 1 && initial.progressBalance === 0,
    'live progress composition must start at level 1 with balance 0', failures);
  check(initial.globalAdds.window === 0 && initial.globalAdds.document === 0,
    'initialising the missions UI must add zero global listeners', failures);

  // Open via the real F4 command key.
  await pressKey('F4', 'F4', 115);
  const opened = await waitUntilExpression(`(() => {
    const active = window.sim.panels.active;
    if (!active || active.id !== 'missions') return null;
    const panel = window.sim.missionsPanel.panel;
    const dialog = panel.dialog;
    const labelled = document.getElementById(dialog.getAttribute('aria-labelledby'));
    const described = document.getElementById(dialog.getAttribute('aria-describedby'));
    const buttons = [...dialog.querySelectorAll('button')];
    const bars = [...dialog.querySelectorAll('[role="progressbar"]')];
    const text = dialog.textContent;
    const stage1 = document.getElementById('missions-stage-campaign-1-first-taxi');
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      role: dialog.getAttribute('role'),
      modal: dialog.getAttribute('aria-modal'),
      label: labelled ? labelled.textContent : null,
      description: described ? described.textContent : null,
      focusedInside: dialog.contains(document.activeElement),
      buttonCount: buttons.length,
      allButtonTypes: buttons.length >= 12 && buttons.every((button) => button.getAttribute('type') === 'button'),
      sections: document.querySelectorAll('[data-missions-section]').length,
      campaignRows: document.getElementById('missions-campaign-stages').children.length,
      stage1State: stage1 ? stage1.getAttribute('data-state') : null,
      stage1AttemptState: stage1 ? stage1.getAttribute('data-attempt-state') : null,
      stage1Failure: stage1 ? stage1.getAttribute('data-failure') : null,
      stage1Replay: stage1 ? stage1.getAttribute('data-replay') : null,
      stage1DefinitionVersion: stage1 ? stage1.getAttribute('data-definition-version') : null,
      dailyRows: document.getElementById('missions-daily-rows').children.length,
      dailySummary: document.getElementById('missions-daily-summary').textContent,
      progressBars: bars.length,
      progressBarSemantics: bars.length >= 4 && bars.every((bar) => bar.getAttribute('aria-valuemin') === '0'
        && bar.getAttribute('aria-valuemax') !== null && bar.getAttribute('aria-valuenow') !== null
        && bar.getAttribute('aria-label')),
      progressSummary: document.getElementById('missions-progress-summary').textContent,
      progressLevel: document.getElementById('missions-progress-summary').getAttribute('data-level'),
      progressBalance: document.getElementById('missions-progress-summary').getAttribute('data-balance-micro-xp'),
      acceptDisabled: document.getElementById('missions-challenge-accept').disabled,
      acceptReason: document.getElementById('missions-challenge-accept').getAttribute('data-disabled-reason'),
      retryReason: document.getElementById('missions-challenge-retry-reason').textContent,
      hasDailyRetry: Boolean(document.getElementById('missions-daily-retry')),
      hasNoXpLossPromise: !/(?:\\bpenalt|pierdere|penaliz|XP loss|lost XP|will lose)/i.test(text),
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(Boolean(opened), 'F4 hotkey must open the missions/progress dialog', failures);
  if (opened) {
    check(opened.open === true && opened.paused === true, 'missions dialog must open as a modal pause host', failures);
    check(opened.role === 'dialog' && opened.modal === 'true', 'missions dialog needs role=dialog and aria-modal=true', failures);
    check(opened.label === 'Missions & progress' && typeof opened.description === 'string' && opened.description.length > 0,
      'missions dialog must be labelled and described', failures);
    check(opened.focusedInside === true, 'focus must enter the missions dialog', failures);
    check(opened.allButtonTypes === true, 'all missions buttons must be type=button', failures);
    check(opened.sections === 5, 'missions dialog must expose campaign/tutorial/daily/progress/challenges sections', failures);
    check(opened.campaignRows === 9, 'campaign section must show 8 stages plus standalone comfort mission', failures);
    check(opened.stage1State === 'AVAILABLE' && opened.stage1AttemptState === ''
      && opened.stage1Failure === '' && opened.stage1Replay === 'false' && opened.stage1DefinitionVersion === '1',
    'mission rows must expose real data-state/data-attempt-state/data-failure/data-replay/definition version', failures);
    check(opened.dailyRows === 3, 'daily section must display the three real daily missions', failures);
    check(opened.dailySummary.includes(initial.dailyTimezone) && opened.dailySummary.includes(`UTC offset ${initial.dailyOffset} min`)
      && opened.dailySummary.includes(`reset at expiresAt ${initial.dailyResetAtMs} ms`),
    'daily panel must show timezone, offset and reset from expiresAt', failures);
    check(opened.progressBars >= 4 && opened.progressBarSemantics === true,
      'progress bars must use semantic role/aria values', failures);
    check(opened.progressLevel === '1' && opened.progressBalance === '0',
      'progress summary must show real level/balance', failures);
    check(opened.acceptDisabled === true && opened.acceptReason === 'NO_OFFER',
      'challenge Accept must show explicit disabled reason NO_OFFER when no offer exists', failures);
    check(/NO_ACTIVE_INSTANCE/.test(opened.retryReason),
      'challenge Try again must show explicit disabled reason when no failed instance exists', failures);
    check(opened.hasDailyRetry === false, 'daily panel must have no retry button', failures);
    check(opened.hasNoXpLossPromise === true, 'missions text must not promise XP loss or penalties', failures);
    check(opened.globalAdds.window === 0 && opened.globalAdds.document === 0,
      'opening the missions dialog must add zero global listeners', failures);
  }

  await pressKey('Tab', 'Tab', 9);
  await pressKey('Tab', 'Tab', 9, 8);
  const trapped = await evaluate(`window.sim.missionsPanel.panel.dialog.contains(document.activeElement)`);
  check(trapped === true, 'Tab/Shift+Tab must stay trapped inside the missions dialog', failures);

  await pressKey('Escape', 'Escape', 27);
  await sleep(80);
  const closed = await evaluate(`(() => {
    const panel = window.sim.missionsPanel.panel;
    const active = document.activeElement;
    const readsBefore = window.sim.missionsUi.stats().reads;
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
      readsDelta: window.sim.missionsUi.stats().reads - readsBefore,
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(closed.open === false && closed.dialogHidden === true && closed.reason === 'ESCAPE',
    'Escape must close the missions dialog through the host port', failures);
  check(closed.paused === false, 'closing the missions dialog must restore the prior unpaused mode', failures);
  check(closed.onVisibleCanvas === true, 'closing must restore focus to the visible presentation canvas', failures);
  check(closed.closedRefresh === 'SKIPPED_CLOSED' && closed.closedReads === 0 && closed.closedRenders === 0
    && closed.readsDelta === 0,
  'closed missions panel must stay zero-read/zero-render', failures);
  check(closed.globalAdds.window === 0 && closed.globalAdds.document === 0,
    'closing the missions dialog must add zero global listeners', failures);

  // Reopen and exercise campaign/tutorial real intents.
  await pressKey('F4', 'F4', 115);
  await waitUntilExpression(`window.sim.panels.active && window.sim.panels.active.id === 'missions'`);

  const campaignFlow = await evaluate(`(() => {
    const panel = window.sim.missionsPanel.panel;
    const status = () => panel.status.textContent;
    const doc = document;
    const c = window.sim.missions.campaign;
    const progress = window.sim.missions.progress;
    const results = {};
    doc.getElementById('missions-campaign-start-campaign-2-first-demonstration').click();
    results.lockedStatus = status();
    doc.getElementById('missions-campaign-start-campaign-1-first-taxi').click();
    results.startedStatus = status();
    results.stage1State = c.getStage('campaign-1-first-taxi').state;
    results.stage1DomState = doc.getElementById('missions-stage-campaign-1-first-taxi').getAttribute('data-state');
    doc.getElementById('missions-campaign-start-campaign-1-first-taxi').click();
    results.repeatStartStatus = status();
    doc.getElementById('missions-campaign-replay-campaign-1-first-taxi').click();
    results.replayWhileActiveStatus = status();
    const ev = (type, tick, payload, eventId) => ({
      version: 1, eventId, type, tick, sessionId: 'session:local', worldEpoch: 0,
      learningEpoch: 0, entities: [], payload,
    });
    c.advance(10);
    results.taxiSelection = c.observeTaxiSelection({ vehicleId: 'taxi:probe:1', driverKind: 'TAXI', tick: 10 }).ok;
    c.advance(20);
    results.manual = c.ingestEvent(ev('MANUAL_START', 20, { vehicleId: 'taxi:probe:1', rideId: 'ride:probe:1' }, 'probe:c:manual')).ok;
    c.advance(30);
    results.pickup = c.ingestEvent(ev('PICKUP', 30, { vehicleId: 'taxi:probe:1', rideId: 'ride:probe:1' }, 'probe:c:pickup')).ok;
    c.advance(40);
    const drop = c.ingestEvent(ev('DROPOFF', 40, { vehicleId: 'taxi:probe:1', rideId: 'ride:probe:1' }, 'probe:c:drop'));
    results.drop = drop.ok && drop.settlements[0] && drop.settlements[0].settlement.status;
    results.stage1AfterFacts = c.getStage('campaign-1-first-taxi').state;
    results.xpAfterSettle = progress.readModel().balanceMicroXp;
    const lastTick = panel.stats().lastOutcome.tick || 0;
    panel.refresh(lastTick + 12);
    results.completedDomState = doc.getElementById('missions-stage-campaign-1-first-taxi').getAttribute('data-state');
    results.completedDomSettlement = doc.getElementById('missions-stage-campaign-1-first-taxi').getAttribute('data-settlement-status');
    results.completedText = doc.getElementById('missions-stage-campaign-1-first-taxi').textContent;
    doc.getElementById('missions-campaign-replay-campaign-1-first-taxi').click();
    results.replayStatus = status();
    results.stage1AttemptAfterReplay = c.getStage('campaign-1-first-taxi').attempt;
    results.stage1DomAttempt = doc.getElementById('missions-stage-campaign-1-first-taxi').getAttribute('data-attempt');
    results.stage1DomReplay = doc.getElementById('missions-stage-campaign-1-first-taxi').getAttribute('data-replay');
    results.xpAfterReplayStart = progress.readModel().balanceMicroXp;
    // Tutorial actions through real buttons.
    const tutorial = window.sim.missions.tutorial;
    doc.getElementById('missions-tutorial-pause').click();
    results.tutorialPauseBeforeStart = status();
    doc.getElementById('missions-tutorial-start').click();
    results.tutorialStarted = status();
    results.tutorialSteps = doc.getElementById('missions-tutorial-steps').children.length;
    doc.getElementById('missions-tutorial-pause').click();
    results.tutorialPaused = status();
    results.tutorialDomPaused = doc.getElementById('missions-tutorial-summary').getAttribute('data-state');
    doc.getElementById('missions-tutorial-resume').click();
    results.tutorialResumed = status();
    doc.getElementById('missions-tutorial-retry').click();
    results.tutorialRetried = status();
    doc.getElementById('missions-tutorial-skip-step').click();
    results.tutorialSkipStep = status();
    doc.getElementById('missions-tutorial-skip-tutorial').click();
    results.tutorialSkipped = status();
    results.tutorialState = tutorial.readModel().state;
    results.tutorialCompletedBy = tutorial.readModel().completedBy;
    results.tutorialProfileWrites = tutorial.readModel().profileWrites;
    results.tutorialLearningJobs = tutorial.readModel().learningJobs;
    results.tutorialXpWrites = tutorial.readModel().xpWrites;
    doc.getElementById('missions-tutorial-start').click();
    results.tutorialStartAfterCompleted = status();
    results.globalAdds = { ...window.__probe.globalAdds };
    return results;
  })()`);
  check(/STAGE_LOCKED/.test(campaignFlow.lockedStatus), 'locked stage start must show real STAGE_LOCKED refusal', failures);
  check(/STARTED/.test(campaignFlow.startedStatus) && campaignFlow.stage1State === 'ACTIVE'
    && campaignFlow.stage1DomState === 'ACTIVE',
  'campaign Start must invoke the real controller and refresh the ACTIVE projection', failures);
  check(/INSTANCE_ALREADY_ACTIVE/.test(campaignFlow.repeatStartStatus)
    && /INSTANCE_ALREADY_ACTIVE/.test(campaignFlow.replayWhileActiveStatus),
  'active stage start/replay must show real INSTANCE_ALREADY_ACTIVE refusals', failures);
  check(campaignFlow.drop === 'SETTLED' && campaignFlow.stage1AfterFacts === 'COMPLETED'
    && campaignFlow.xpAfterSettle === 100000000,
  'real stage 1 facts must settle and credit 100 XP once', failures);
  check(campaignFlow.completedDomState === 'COMPLETED' && campaignFlow.completedDomSettlement === 'SETTLED'
    && /100 XP/.test(campaignFlow.completedText),
  'completed campaign row must show real completion/settlement/reward', failures);
  check(/REPLAYED/.test(campaignFlow.replayStatus) && campaignFlow.stage1AttemptAfterReplay === 2
    && campaignFlow.stage1DomAttempt === '2' && campaignFlow.stage1DomReplay === 'true'
    && campaignFlow.xpAfterReplayStart === 100000000,
  'campaign Replay must start attempt 2 without granting extra XP', failures);
  check(/TUTORIAL_NOT_STARTED/.test(campaignFlow.tutorialPauseBeforeStart), 'tutorial Pause before start must show TUTORIAL_NOT_STARTED', failures);
  check(/STARTED/.test(campaignFlow.tutorialStarted) && campaignFlow.tutorialSteps === 5,
    'tutorial Start must start the 5-step tutorial', failures);
  check(/PAUSED/.test(campaignFlow.tutorialPaused) && campaignFlow.tutorialDomPaused === 'PAUSED'
    && /ACTIVE/.test(campaignFlow.tutorialResumed) && /RETRIED/.test(campaignFlow.tutorialRetried),
  'tutorial Pause/Resume/Retry must drive the real state machine', failures);
  check(/STEP_SKIPPED/.test(campaignFlow.tutorialSkipStep) && /TUTORIAL_SKIPPED/.test(campaignFlow.tutorialSkipped)
    && campaignFlow.tutorialState === 'COMPLETED' && campaignFlow.tutorialCompletedBy === 'SKIP',
  'tutorial Skip step/Skip tutorial must complete through real facts', failures);
  check(campaignFlow.tutorialProfileWrites === 0 && campaignFlow.tutorialLearningJobs === 0
    && campaignFlow.tutorialXpWrites === 0,
  'tutorial must keep structural zero profile/job/XP writes', failures);
  check(/TUTORIAL_ALREADY_COMPLETED/.test(campaignFlow.tutorialStartAfterCompleted),
    'tutorial Start after completion must show TUTORIAL_ALREADY_COMPLETED', failures);
  check(campaignFlow.globalAdds.window === 0 && campaignFlow.globalAdds.document === 0,
    'campaign/tutorial actions must add zero global listeners', failures);

  // Daily real completion + claim + duplicate.
  const dailyFlow = await evaluate(`(() => {
    const panel = window.sim.missionsPanel.panel;
    const status = () => panel.status.textContent;
    const doc = document;
    const daily = window.sim.missions.daily;
    const progress = window.sim.missions.progress;
    const results = {};
    results.balanceBeforeClaim = progress.readModel().balanceMicroXp;
    doc.getElementById('missions-daily-claim').click();
    results.emptyClaimStatus = status();
    results.balanceAfterEmptyClaim = progress.readModel().balanceMicroXp;
    const model = daily.readModel();
    const row = model.rows.find((entry) => entry.state === 'ACTIVE'
      && (entry.objectiveType === 'MANUAL_DROPOFFS' || entry.objectiveType === 'DROPOFFS')
      && entry.minRating === null && entry.requireComfort !== true && entry.mixedProportion === null);
    if (!row) return { error: 'no simple active daily row', rows: model.rows.map((entry) => ({ type: entry.objectiveType, state: entry.state })) };
    results.row = { slot: row.slot, type: row.objectiveType, target: row.target, zone: row.zone, control: row.controlRequirement };
    const ev = (type, tick, payload, id) => ({
      version: 1, eventId: id, type, tick, sessionId: 'session:local', worldEpoch: 0,
      learningEpoch: 0, entities: [], payload,
    });
    let tick = daily.tick;
    let counter = 0;
    const nextId = () => 'probe:daily:' + (++counter);
    const usesManual = row.objectiveType === 'MANUAL_DROPOFFS' || row.controlRequirement === 'MANUAL';
    for (let index = 0; index < row.target; index += 1) {
      const rideId = 'ride:probe:daily:' + index;
      const vehicleId = 'taxi:probe:1';
      const base = { vehicleId, rideId };
      if (usesManual) {
        tick += 10; daily.advance(tick);
        daily.ingestEvent(ev('MANUAL_START', tick, base, nextId()));
      }
      tick += 4; daily.advance(tick);
      const pickup = daily.ingestEvent(ev('PICKUP', tick, base, nextId()));
      if (!pickup.ok) { results.pickupError = pickup.reason; break; }
      tick += 20; daily.advance(tick);
      const dropPayload = { ...base };
      if (row.zone !== null) dropPayload.zoneId = row.zone;
      const drop = daily.ingestEvent(ev('DROPOFF', tick, dropPayload, nextId()));
      if (!drop.ok) { results.dropError = drop.reason; break; }
      if (usesManual) {
        tick += 2; daily.advance(tick);
        daily.ingestEvent(ev('MANUAL_END', tick, base, nextId()));
      }
    }
    const afterComplete = daily.readModel();
    results.rewardsGranted = afterComplete.rewards.length;
    results.rewardAmounts = afterComplete.rewards.map((reward) => reward.amountMicroXp);
    results.balanceBeforeRealClaim = progress.readModel().balanceMicroXp;
    const lastTick = panel.stats().lastOutcome.tick || 0;
    panel.refresh(lastTick + 12);
    results.domRewardGranted = doc.getElementById('missions-daily-rows').textContent.includes('reward granted: GRANTED');
    doc.getElementById('missions-daily-claim').click();
    results.claimStatus = status();
    const afterClaim = progress.readModel();
    results.balanceAfterClaim = afterClaim.balanceMicroXp;
    results.entryCountAfterClaim = afterClaim.entries.length;
    results.debits = afterClaim.debits;
    results.levelAfterClaim = afterClaim.level;
    results.progressDomBalance = doc.getElementById('missions-progress-summary').getAttribute('data-balance-micro-xp');
    results.progressDomLevel = doc.getElementById('missions-progress-summary').getAttribute('data-level');
    results.progressHistoryRows = doc.getElementById('missions-progress-history').children.length;
    results.progressHistoryText = doc.getElementById('missions-progress-history').textContent;
    results.levelBarNow = document.getElementById('missions-progress-level-bar').getAttribute('aria-valuenow');
    results.levelBarMax = document.getElementById('missions-progress-level-bar').getAttribute('aria-valuemax');
    results.levelProgress = {
      progressMicroXp: afterClaim.levelProgress.progressMicroXp,
      requiredMicroXp: afterClaim.levelProgress.requiredMicroXp,
    };
    results.progressDailyText = document.getElementById('missions-progress-daily-content').textContent;
    doc.getElementById('missions-daily-claim').click();
    results.duplicateClaimStatus = status();
    const afterDuplicate = progress.readModel();
    results.balanceAfterDuplicate = afterDuplicate.balanceMicroXp;
    results.entryCountAfterDuplicate = afterDuplicate.entries.length;
    results.duplicateCount = window.sim.missionsUi.stats().duplicates;
    results.globalAdds = { ...window.__probe.globalAdds };
    return results;
  })()`);
  check(!dailyFlow.error, `daily probe setup failed: ${dailyFlow.error ?? ''}`, failures);
  if (!dailyFlow.error) {
    check(/NO_REWARDS_GRANTED/.test(dailyFlow.emptyClaimStatus)
      && dailyFlow.balanceAfterEmptyClaim === dailyFlow.balanceBeforeClaim,
    'claiming before any daily reward must show NO_REWARDS_GRANTED without XP change', failures);
    check(dailyFlow.rewardsGranted >= 1 && dailyFlow.balanceBeforeRealClaim === dailyFlow.balanceBeforeClaim,
      'daily completion must grant a reward row without crediting XP before claim', failures);
    check(dailyFlow.domRewardGranted === true, 'daily panel must show the real granted reward row after refresh', failures);
    const expectedBalance = dailyFlow.balanceBeforeClaim + dailyFlow.rewardAmounts.reduce((sum, amount) => sum + amount, 0);
    check(/CREDITED/.test(dailyFlow.claimStatus) && dailyFlow.balanceAfterClaim === expectedBalance
      && dailyFlow.balanceAfterClaim !== dailyFlow.balanceBeforeClaim && dailyFlow.debits === 0,
    'Claim daily XP must credit real daily rewards once through progress', failures);
    check(dailyFlow.progressDomBalance === String(dailyFlow.balanceAfterClaim)
      && dailyFlow.progressDomLevel === String(dailyFlow.levelAfterClaim)
      && dailyFlow.progressHistoryRows >= 1 && dailyFlow.progressHistoryRows <= 12
      && dailyFlow.progressHistoryText.includes('DAILY'),
    'progress panel must refresh with real balance/level/history rows', failures);
    check(dailyFlow.levelBarNow === String(dailyFlow.levelProgress.progressMicroXp)
      && dailyFlow.levelBarMax === String(dailyFlow.levelProgress.requiredMicroXp),
    'level progress bar aria values must match the real levelProgress read model', failures);
    check(dailyFlow.progressDailyText.includes(initial.dailyTimezone)
      && dailyFlow.progressDailyText.includes(initial.dailyDate)
      && dailyFlow.progressDailyText.includes(`reset at expiresAt ${initial.dailyResetAtMs} ms`)
      && dailyFlow.progressDailyText.includes('State:'),
    'progress panel must show daily objectives, timezone, reset time and states', failures);
    check(/DUPLICATE/.test(dailyFlow.duplicateClaimStatus)
      && dailyFlow.balanceAfterDuplicate === dailyFlow.balanceAfterClaim
      && dailyFlow.entryCountAfterDuplicate === dailyFlow.entryCountAfterClaim
      && dailyFlow.duplicateCount >= 1,
    'second daily claim must show real DUPLICATE with no additional XP', failures);
    check(dailyFlow.globalAdds.window === 0 && dailyFlow.globalAdds.document === 0,
      'daily claim actions must add zero global listeners', failures);
  }

  // Challenge real offer lifecycle, refusals, duplicates, retry and decline.
  const challengeFlow = await evaluate(`(() => {
    const panel = window.sim.missionsPanel.panel;
    const status = () => panel.status.textContent;
    const doc = document;
    const director = window.sim.missions.director;
    const progress = window.sim.missions.progress;
    const service = window.sim.missionsUi;
    const results = {};
    doc.getElementById('missions-challenge-request-offer').click();
    results.earlyOfferStatus = status();
    results.earlyOffer = director.readModel().activeOffer;
    doc.getElementById('missions-challenge-toggle-offers').click();
    results.offersOffStatus = status();
    results.offersEnabledAfterOff = director.readModel().offersEnabled;
    results.offersOffDom = document.getElementById('missions-challenges-summary').getAttribute('data-offers-enabled');
    doc.getElementById('missions-challenge-toggle-offers').click();
    results.offersOnStatus = status();
    results.offersEnabledAfterOn = director.readModel().offersEnabled;
    const advance = director.advance(1800);
    results.directorAdvanceOk = advance.ok;
    doc.getElementById('missions-challenge-request-offer').click();
    results.offerStatus = status();
    const offered = director.readModel();
    results.offerTitle = offered.activeOffer ? offered.activeOffer.title : null;
    results.offerId = offered.activeOffer ? offered.activeOffer.offerId : null;
    if (!offered.activeOffer) {
      results.error = 'offer not created: ' + status();
      return results;
    }
    results.offerDomText = document.getElementById('missions-challenge-offer').textContent;
    results.offerDomId = document.getElementById('missions-challenge-offer').getAttribute('data-offer-id');
    results.acceptEnabled = !document.getElementById('missions-challenge-accept').disabled;
    results.declineEnabled = !document.getElementById('missions-challenge-decline').disabled;
    results.retryDisabledReason = document.getElementById('missions-challenge-retry').getAttribute('data-disabled-reason');
    const balanceBefore = progress.readModel().balanceMicroXp;
    results.balanceBeforeAccept = balanceBefore;
    doc.getElementById('missions-challenge-accept').click();
    results.acceptStatus = status();
    const active = director.readModel().activeInstance;
    results.activeState = active ? active.state : null;
    results.activeInstanceId = active ? active.instanceId : null;
    results.balanceAfterAccept = progress.readModel().balanceMicroXp;
    results.acceptDisabledAfter = document.getElementById('missions-challenge-accept').disabled;
    results.acceptDisabledReasonAfter = document.getElementById('missions-challenge-accept').getAttribute('data-disabled-reason');
    results.instanceDomText = document.getElementById('missions-challenge-instance').textContent;
    const duplicate = panel.sendIntent('challengeAccept', {});
    results.duplicateCode = duplicate.code;
    results.duplicateFlag = duplicate.duplicate;
    results.duplicateStatus = status();
    results.instanceAfterDuplicate = director.readModel().activeInstance.instanceId;
    results.serviceDuplicates = service.stats().duplicates;
    const retryRefusal = panel.sendIntent('challengeRetry', {});
    results.retryWhileActiveCode = retryRefusal.code;
    results.retryWhileActiveReason = retryRefusal.reason;
    results.retryWhileActiveStatus = status();
    const deadlineTick = active ? active.deadlineTick : 0;
    const failAdvance = director.advance(deadlineTick + 1);
    results.failAdvanceOk = failAdvance.ok;
    const failedModel = director.readModel();
    results.failedLastState = failedModel.lastResult ? failedModel.lastResult.state : null;
    results.failedReason = failedModel.lastResult ? failedModel.lastResult.terminalReason : null;
    results.balanceAfterFail = progress.readModel().balanceMicroXp;
    const lastTick = panel.stats().lastOutcome.tick || 0;
    panel.refresh(lastTick + 12);
    results.lastResultDomText = document.getElementById('missions-challenge-last-result').textContent;
    results.retryEnabledAfterFail = !document.getElementById('missions-challenge-retry').disabled;
    results.retryDisabledAfterFail = document.getElementById('missions-challenge-retry').getAttribute('data-disabled-reason');
    doc.getElementById('missions-challenge-retry').click();
    results.retryStatus = status();
    const retried = director.readModel().activeInstance;
    results.retriedState = retried ? retried.state : null;
    results.retriedAttempt = retried ? retried.attempt : null;
    results.retriedInstanceId = retried ? retried.instanceId : null;
    results.retriedNewIdentity = Boolean(retried && retried.instanceId !== results.activeInstanceId);
    results.balanceAfterRetry = progress.readModel().balanceMicroXp;
    results.retriedDomId = document.getElementById('missions-challenge-instance').getAttribute('data-instance-id');
    // Cancel retried instance through the public API, pass cooldown, request a fresh offer and decline it.
    director.cancelInstance('SCENARIO_RESET');
    const cooldownUntil = director.readModel().cooldownUntilTick;
    const cooldownAdvance = director.advance(cooldownUntil + 1);
    results.cooldownAdvanceOk = cooldownAdvance.ok;
    doc.getElementById('missions-challenge-request-offer').click();
    results.secondOfferStatus = status();
    const secondOffer = director.readModel().activeOffer;
    results.secondOfferCreated = Boolean(secondOffer);
    if (secondOffer) {
      const balanceBeforeDecline = progress.readModel().balanceMicroXp;
      results.balanceBeforeDecline = balanceBeforeDecline;
      const entriesBeforeDecline = progress.readModel().entries.length;
      doc.getElementById('missions-challenge-decline').click();
      results.declineStatus = status();
      const afterDecline = director.readModel();
      results.declinedLastState = afterDecline.lastResult ? afterDecline.lastResult.state : null;
      results.declinedXpDelta = afterDecline.lastResult && afterDecline.lastResult.reaction
        ? afterDecline.lastResult.reaction.xpDelta : null;
      results.declinedRewardXpDelta = afterDecline.lastResult && afterDecline.lastResult.reward
        ? afterDecline.lastResult.reward.xpDelta : null;
      results.declinedRewardGranted = afterDecline.lastResult ? afterDecline.lastResult.rewardGranted : null;
      results.declinedReactionText = afterDecline.lastResult && afterDecline.lastResult.reaction
        ? afterDecline.lastResult.reaction.text : null;
      results.balanceAfterDecline = progress.readModel().balanceMicroXp;
      results.entriesAfterDecline = progress.readModel().entries.length;
      results.entriesBeforeDecline = entriesBeforeDecline;
      results.declineDomText = document.getElementById('missions-challenge-last-result').textContent;
      results.declineAcceptReason = document.getElementById('missions-challenge-accept').getAttribute('data-disabled-reason');
    }
    results.recordsText = document.getElementById('missions-challenge-records').textContent;
    results.challengeDailyText = document.getElementById('missions-challenge-daily').textContent;
    doc.getElementById('missions-challenge-continue').click();
    results.panelOpenAfterContinue = panel.isOpen;
    results.lastOutcomeCode = service.stats().lastOutcome ? service.stats().lastOutcome.code : null;
    results.pausedAfterContinue = window.sim.params.paused;
    results.globalAdds = { ...window.__probe.globalAdds };
    return results;
  })()`);
  check(/ACTIVE_PLAY_REQUIRED/.test(challengeFlow.earlyOfferStatus) && challengeFlow.earlyOffer === null,
    'Request offer before 15 s active play must show real ACTIVE_PLAY_REQUIRED refusal', failures);
  check(/OFFERS_DISABLED/.test(challengeFlow.offersOffStatus) && challengeFlow.offersEnabledAfterOff === false
    && challengeFlow.offersOffDom === 'false',
  'offer toggle off must call real setOffersEnabled and refresh the summary', failures);
  check(/OFFERS_ENABLED/.test(challengeFlow.offersOnStatus) && challengeFlow.offersEnabledAfterOn === true,
    'offer toggle on must call real setOffersEnabled', failures);
  check(challengeFlow.directorAdvanceOk === true && /OFFERED/.test(challengeFlow.offerStatus)
    && Boolean(challengeFlow.offerTitle) && Boolean(challengeFlow.offerId)
    && challengeFlow.offerDomId === challengeFlow.offerId
    && challengeFlow.offerDomText.includes(challengeFlow.offerTitle)
    && challengeFlow.offerDomText.includes('Premise:')
    && challengeFlow.offerDomText.includes('Deadline tick:'),
  `Request offer must create and render a real offer: ${challengeFlow.error ?? ''}`, failures);
  if (!challengeFlow.error) {
    check(challengeFlow.acceptEnabled === true && challengeFlow.declineEnabled === true
      && /NO_ACTIVE_INSTANCE/.test(challengeFlow.retryDisabledReason || ''),
    'offer must enable Accept/Decline and show Try again disabled reason', failures);
    check(/ACCEPTED/.test(challengeFlow.acceptStatus) && challengeFlow.activeState === 'ACCEPTED'
      && challengeFlow.balanceAfterAccept === challengeFlow.balanceBeforeAccept
      && challengeFlow.acceptDisabledAfter === true && challengeFlow.acceptDisabledReasonAfter === 'NO_OFFER'
      && challengeFlow.instanceDomText.includes(challengeFlow.activeInstanceId),
    'Accept must invoke the real director, render the instance and keep XP unchanged', failures);
    check(challengeFlow.duplicateCode === 'DUPLICATE' && challengeFlow.duplicateFlag === true
      && /DUPLICATE/.test(challengeFlow.duplicateStatus)
      && challengeFlow.instanceAfterDuplicate === challengeFlow.activeInstanceId
      && challengeFlow.serviceDuplicates >= 1,
    'duplicate accept through the panel port must show real DUPLICATE without replacing the instance', failures);
    check(challengeFlow.retryWhileActiveCode === 'NOT_FAILED'
      && challengeFlow.retryWhileActiveReason === 'NOT_FAILED'
      && /NOT_FAILED/.test(challengeFlow.retryWhileActiveStatus),
    'Try again while active must show real NOT_FAILED refusal', failures);
    check(challengeFlow.failAdvanceOk === true && challengeFlow.failedLastState === 'FAILED'
      && challengeFlow.failedReason === 'DEADLINE_EXPIRED'
      && challengeFlow.balanceAfterFail === challengeFlow.balanceBeforeAccept,
    'deadline failure must record FAILED DEADLINE_EXPIRED without XP change', failures);
    check(challengeFlow.retryEnabledAfterFail === true
      && challengeFlow.retryDisabledAfterFail === ''
      && /DEADLINE_EXPIRED/.test(challengeFlow.lastResultDomText)
      && challengeFlow.lastResultDomText.includes('XP statement:')
      && challengeFlow.lastResultDomText.includes('Reaction:'),
    'failed result must render deadline reason, reaction and XP statement and enable Try again', failures);
    check(/ACTIVE/.test(challengeFlow.retryStatus) && challengeFlow.retriedState === 'ACTIVE'
      && challengeFlow.retriedAttempt >= 2 && challengeFlow.retriedNewIdentity === true
      && challengeFlow.balanceAfterRetry === challengeFlow.balanceBeforeAccept
      && challengeFlow.retriedInstanceId !== null
      && challengeFlow.retriedDomId === challengeFlow.retriedInstanceId,
    'Try again after failure must start a new real attempt at zero XP and refresh the projection', failures);
    check(challengeFlow.cooldownAdvanceOk === true && /OFFERED/.test(challengeFlow.secondOfferStatus)
      && challengeFlow.secondOfferCreated === true,
    'second offer after cooldown must be created through the real panel intent', failures);
    check(/DECLINED/.test(challengeFlow.declineStatus) && challengeFlow.declinedLastState === 'DECLINED'
      && challengeFlow.declinedXpDelta === 0 && challengeFlow.declinedRewardXpDelta === 0
      && challengeFlow.declinedRewardGranted === false
      && challengeFlow.balanceAfterDecline === challengeFlow.balanceBeforeDecline
      && challengeFlow.entriesAfterDecline === challengeFlow.entriesBeforeDecline
      && challengeFlow.declineAcceptReason === 'NO_OFFER',
    'Decline must show real DECLINED reaction/XP statement with zero XP or ledger change', failures);
    check(typeof challengeFlow.declinedReactionText === 'string'
      && challengeFlow.declineDomText.includes(challengeFlow.declinedReactionText)
      && /XP statement:/.test(challengeFlow.declineDomText),
    'declined result must render the real domain reaction text and XP statement', failures);
    check(/No challenge records yet/.test(challengeFlow.recordsText)
      && challengeFlow.challengeDailyText.includes(initial.dailyDate),
    'challenges section must render records and the three daily missions summary', failures);
    check(challengeFlow.panelOpenAfterContinue === false && challengeFlow.lastOutcomeCode === 'CONTINUE_DRIVING'
      && challengeFlow.pausedAfterContinue === false,
    'Continue driving must send its intent, close the dialog and restore unpaused control', failures);
    check(challengeFlow.globalAdds.window === 0 && challengeFlow.globalAdds.document === 0,
      'challenge actions must add zero global listeners', failures);
  }

  // Final truthfulness scan while open? Panel is closed now; check last snapshot text in DOM (dialog hidden still has content).
  const truthfulness = await evaluate(`(() => {
    const text = document.getElementById('missions-section-challenges').textContent + ' '
      + document.getElementById('missions-section-daily').textContent + ' '
      + document.getElementById('missions-section-progress').textContent + ' '
      + document.getElementById('missions-section-campaign').textContent + ' '
      + document.getElementById('missions-section-tutorial').textContent;
    return {
      forbidden: /(?:\\bpenalt|pierdere|penaliz|XP loss|lost XP|will lose)/i.test(text),
      hasDeclineReaction: text.includes('No XP is lost.'),
      globalAdds: { ...window.__probe.globalAdds },
    };
  })()`);
  check(truthfulness.forbidden === false, 'missions panels must never promise lost XP or penalties', failures);
  check(truthfulness.hasDeclineReaction === true, 'decline reaction must be the real domain-authored line', failures);
  check(truthfulness.globalAdds.window === 0 && truthfulness.globalAdds.document === 0,
    'missions UI must add zero global listeners over the whole flow', failures);

  const after = await evaluate(`(async () => {
    const beforeFrames = window.sim.data().frames;
    await new Promise((resolveWait) => setTimeout(resolveWait, 400));
    const data = window.sim.data();
    return { beforeFrames, afterFrames: data.frames, tick: data.tick, paused: window.sim.params.paused };
  })()`);
  check(after.afterFrames > after.beforeFrames && after.paused === false,
    'live browser game must keep advancing frames after missions UI actions', failures);

  const result = {
    ready,
    initial,
    opened,
    closed,
    campaignFlow,
    dailyFlow,
    challengeFlow,
    truthfulness,
    liveGameAfter: after,
    failures,
    consoleErrors: errors.slice(0, 5),
  };
  console.log('missions UI probe:', JSON.stringify(result, null, 2));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 3).join(' | '));
  if (errors.length) console.error('console errors:', errors.slice(0, 5).join(' | '));

  if (!failures.length && !errors.length) {
    console.log('✓ missions/tutorial/daily/progress/challenge UI browser probe passed');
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
