#!/usr/bin/env node
/**
 * Headless browser probe for PBI 357: V2 extended challenges and composed
 * V1+V2 catalog (15 V2 templates, 12+15=27 composed).
 *
 * Starts the static server, opens `/?test` in headless Chrome via the DevTools
 * protocol and verifies the real browser composition:
 *   - `sim.v2Challenges` exposes the composed 27-template catalog, 15 V2
 *     templates in five families, 15 covered R keys and 41 explicitly
 *     uncovered R keys with a closed coverage report;
 *   - the accessible missions panel F4 dialog renders all 27 templates without
 *     duplicate rows, displays V2 keys/units, keeps focus trap/Escape/closed
 *     zero-read behavior and adds zero global listeners;
 *   - a real V2 offer/accept/activate/evaluate/reward/record flow runs through
 *     the panel buttons, director and progress domains with no duplicate
 *     records, no XP debit and no lost XP;
 *   - wrong-unit template validation and preflight refusals fail closed, and
 *     a real panel refusal is shown in the dialog status region;
 *   - zero console errors and the live frame loop keeps advancing.
 *
 *   node tools/probe-v2-challenges.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-v2-challenges.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_V2_CHALLENGES_PORT || process.env.PROBE_PORT || 5215);
const DEBUG_PORT = Number(process.env.PROBE_V2_CHALLENGES_DEBUG_PORT || process.env.PROBE_DEBUG_PORT || 9368);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-v2-challenges-probe-'));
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
  const pressKey = async (code, keyValue, virtualKey, modifiers = 0) => {
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown', code, key: keyValue, windowsVirtualKeyCode: virtualKey, nativeVirtualKeyCode: virtualKey, modifiers,
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp', code, key: keyValue, windowsVirtualKeyCode: virtualKey, nativeVirtualKeyCode: virtualKey, modifiers,
    });
    await sleep(60);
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

  let ready = null;
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    if (errors.length) break;
    ready = await evaluate(`(() => {
      if (!window.sim || !window.sim.v2Challenges || !window.sim.missions || !window.sim.missionsPanel) return null;
      const data = window.sim.data();
      if (!(data.frames > 2) || !document.getElementById('loading').hidden) return null;
      return { frames: data.frames, tick: data.tick };
    })()`).catch(() => null);
    if (ready) break;
    await sleep(200);
  }
  if (!ready) {
    for (const error of errors.slice(0, 5)) console.error('console:', error);
    throw new Error('Game did not reach a ready first frame with sim.v2Challenges');
  }

  const failures = [];

  // Unlock audio gesture once, then instrument global listener adds.
  await evaluate(`(() => {
    for (let i = 0; i < 2; i++) {
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyH', key: 'h' }));
      window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyH', key: 'h' }));
    }
    window.__v2ChallengeProbe = {
      globalAdds: { window: 0, document: 0 },
      origWindowAdd: window.addEventListener.bind(window),
      origDocumentAdd: document.addEventListener.bind(document),
    };
    window.addEventListener = function(...args) {
      window.__v2ChallengeProbe.globalAdds.window++;
      return window.__v2ChallengeProbe.origWindowAdd(...args);
    };
    document.addEventListener = function(...args) {
      window.__v2ChallengeProbe.globalAdds.document++;
      return window.__v2ChallengeProbe.origDocumentAdd(...args);
    };
    return true;
  })()`);

  const initial = await evaluate(`(() => {
    const sim = window.sim;
    const v2 = sim.v2Challenges;
    const panel = sim.missionsPanel.panel;
    const closed = panel.refresh(0);
    const catalog = v2.catalog;
    const templateIds = catalog.templates.map((template) => template.templateId);
    const v1Ids = templateIds.filter((id) => !id.startsWith('challenge-v2-'));
    const v2Ids = templateIds.filter((id) => id.startsWith('challenge-v2-'));
    const titles = new Set(catalog.templates.map((template) => template.title.trim().toLowerCase()));
    const signatures = new Set(catalog.templates.map((template) => template.objectiveSignature));
    const coverage = v2.coverage;
    const coverageEntries = coverage.entries || [];
    return {
      version: v2.version,
      catalogCount: catalog.count,
      catalogId: catalog.catalogId,
      families: catalog.families,
      templateIds,
      uniqueTemplateIds: new Set(templateIds).size,
      v1Count: v1Ids.length,
      v2Count: v2Ids.length,
      uniqueTitles: titles.size,
      uniqueSignatures: signatures.size,
      v2TemplateCount: v2.templates.length,
      coveredKeys: v2.coveredKeys,
      uncoveredKeys: v2.uncoveredKeys,
      coverageCounts: {
        total: coverage.totalReservedKeys,
        covered: coverage.coveredCount,
        uncovered: coverage.uncoveredCount,
        entries: coverageEntries.length,
      },
      coverageValid: v2.validateCoverage().ok,
      closedCode: closed.code,
      closedReads: closed.reads,
      closedRenders: closed.renders,
      panelReads: panel.stats().reads,
      panelRenders: panel.stats().renders,
      serviceReads: sim.missionsUi.stats().reads,
      hotkey: sim.missions.hotkey,
      globalAdds: { ...window.__v2ChallengeProbe.globalAdds },
    };
  })()`);
  check(initial.version === '357-v2-challenges-v1', 'sim.v2Challenges version must be 357-v2-challenges-v1', failures);
  check(initial.catalogCount === 27 && initial.catalogId === 'challenge-catalog-composed-v1',
    'composed challenge catalog must expose 27 templates in challenge-catalog-composed-v1', failures);
  check(initial.uniqueTemplateIds === 27 && initial.v1Count === 12 && initial.v2Count === 15
    && initial.v2TemplateCount === 15, 'catalog must have 12 unique V1 and 15 unique V2 templates', failures);
  check(initial.uniqueTitles === 27 && initial.uniqueSignatures === 27,
    'composed catalog must have unique titles and objective signatures', failures);
  for (const family of ['efficiency', 'exploration', 'discipline', 'precision',
    'controlled-destruction', 'experiment', 'pedestrians', 'routing', 'signals', 'hazards', 'service']) {
    check(initial.families.includes(family), `composed catalog must include family ${family}`, failures);
  }
  check(initial.coveredKeys.length === 15 && initial.uncoveredKeys.length === 41,
    'coverage report must claim 15 covered keys and report 41 uncovered keys', failures);
  check(initial.coverageCounts.total === 56 && initial.coverageCounts.covered === 15
    && initial.coverageCounts.uncovered === 41 && initial.coverageCounts.entries === 56
    && initial.coverageValid === true, 'coverage report must explicitly list all 56 V2 R keys', failures);
  check(initial.closedCode === 'SKIPPED_CLOSED' && initial.closedReads === 0 && initial.closedRenders === 0,
    'closed missions panel must perform zero reads/renders', failures);
  check(initial.panelReads === 0 && initial.panelRenders === 0 && initial.serviceReads === 0,
    'closed panel/service must not read domain models', failures);
  check(initial.hotkey === 'F4', 'missions panel hotkey must stay F4', failures);
  check(initial.globalAdds.window === 0 && initial.globalAdds.document === 0,
    'initializing the probe handle must add zero global listeners', failures);

  // Open the real F4 dialog and verify template rows, focus trap and refusal-safe text.
  await pressKey('F4', 'F4', 115);
  const opened = await waitUntilExpression(`(() => {
    const active = window.sim.panels.active;
    if (!active || active.id !== 'missions') return null;
    const panel = window.sim.missionsPanel.panel;
    const dialog = panel.dialog;
    const rows = [...document.querySelectorAll('#missions-challenge-templates [data-template-id]')];
    const rowIds = rows.map((row) => row.getAttribute('data-template-id'));
    const v2Rows = rows.filter((row) => (row.getAttribute('data-template-id') || '').startsWith('challenge-v2-'));
    const v1Rows = rows.filter((row) => !(row.getAttribute('data-template-id') || '').startsWith('challenge-v2-'));
    const sample = document.getElementById('missions-challenge-template-challenge-v2-pedestrian-clearance');
    const text = document.getElementById('missions-section-challenges').textContent;
    return {
      open: panel.isOpen,
      paused: window.sim.params.paused,
      role: dialog.getAttribute('role'),
      modal: dialog.getAttribute('aria-modal'),
      focusedInside: dialog.contains(document.activeElement),
      buttonsAllType: [...dialog.querySelectorAll('button')].length >= 30
        && [...dialog.querySelectorAll('button')].every((button) => button.getAttribute('type') === 'button'),
      sections: document.querySelectorAll('[data-missions-section]').length,
      rows: rows.length,
      uniqueRows: new Set(rowIds).size,
      v1Rows: v1Rows.length,
      v2Rows: v2Rows.length,
      summaryCount: document.getElementById('missions-challenges-summary').getAttribute('data-template-count'),
      summaryFamilies: document.getElementById('missions-challenges-summary').getAttribute('data-template-families'),
      sampleExists: Boolean(sample),
      sampleFamily: sample ? sample.getAttribute('data-family') : null,
      sampleThresholdKey: sample ? sample.getAttribute('data-threshold-key') : null,
      sampleThresholdUnit: sample ? sample.getAttribute('data-threshold-unit') : null,
      hasV2Title: text.includes('Pedestrian Clearance') && text.includes('challenge-v2-pedestrian-clearance'),
      forbiddenXpWording: /(?:\\bpenalt|pierdere|penaliz|XP loss|lost XP|will lose)/i.test(document.getElementById('missions-section-challenges').textContent),
      globalAdds: { ...window.__v2ChallengeProbe.globalAdds },
    };
  })()`);
  check(Boolean(opened), 'F4 must open the missions dialog', failures);
  if (opened) {
    check(opened.open === true && opened.paused === true && opened.role === 'dialog' && opened.modal === 'true'
      && opened.focusedInside === true, 'missions dialog must open modal with focus inside', failures);
    check(opened.buttonsAllType === true && opened.sections === 5, 'missions dialog must expose 5 sections and native buttons', failures);
    check(opened.rows === 27 && opened.uniqueRows === 27 && opened.v1Rows === 12 && opened.v2Rows === 15,
      `panel must display 27 unique V1+V2 template rows without duplicates (got ${opened.rows}/${opened.uniqueRows})`, failures);
    check(opened.summaryCount === '27' && String(opened.summaryFamilies).split(',').length === 11,
      'panel summary must report 27 templates across 11 families', failures);
    check(opened.sampleExists && opened.sampleFamily === 'pedestrians'
      && opened.sampleThresholdKey === 'pedestrian_clearance' && opened.sampleThresholdUnit === 'm'
      && opened.hasV2Title === true, 'V2 template row must show real family/key/unit and rendered title', failures);
    check(opened.forbiddenXpWording === false, 'challenge panel text must not promise XP loss or penalties', failures);
    check(opened.globalAdds.window === 0 && opened.globalAdds.document === 0,
      'opening the F4 missions dialog must add zero global listeners', failures);
  }

  // Tab focus trap.
  await pressKey('Tab', 'Tab', 9);
  const trapped = await evaluate(`window.sim.missionsPanel.panel.dialog.contains(document.activeElement)`);
  check(trapped === true, 'Tab must keep focus trapped in the missions dialog', failures);

  // Escape closes, restores focus/pause and returns to zero-read closed mode.
  const beforeEscape = await evaluate(`({ paused: window.sim.params.paused })`);
  await pressKey('Escape', 'Escape', 27);
  const closedAfterEscape = await waitUntilExpression(`(() => {
    const active = window.sim.panels.active;
    const panel = window.sim.missionsPanel.panel;
    if (active || panel.isOpen) return null;
    return { paused: window.sim.params.paused };
  })()`);
  const closedCheck = await evaluate(`(() => {
    const panel = window.sim.missionsPanel.panel;
    const readsBefore = window.sim.missionsUi.stats().reads;
    const rendersBefore = panel.stats().renders;
    const closed = panel.refresh(0);
    return {
      code: closed.code,
      reads: closed.reads,
      renders: closed.renders,
      serviceReadsDelta: window.sim.missionsUi.stats().reads - readsBefore,
      rendersDelta: panel.stats().renders - rendersBefore,
      globalAdds: { ...window.__v2ChallengeProbe.globalAdds },
    };
  })()`);
  check(Boolean(closedAfterEscape) && closedAfterEscape.paused === false && beforeEscape.paused === true,
    'Escape must close the dialog and restore the prior unpaused state', failures);
  check(closedCheck.code === 'SKIPPED_CLOSED' && closedCheck.reads === 0 && closedCheck.renders === 0
    && closedCheck.serviceReadsDelta === 0 && closedCheck.rendersDelta === 0,
  'closed missions panel must return to zero reads/renders', failures);
  check(closedCheck.globalAdds.window === 0 && closedCheck.globalAdds.document === 0,
    'closing the dialog must keep global listener adds at zero', failures);

  // Reopen for the real V2 offer/accept/evaluate/reward/record flow.
  await pressKey('F4', 'F4', 115);
  const reopened = await waitUntilExpression(`Boolean(window.sim.panels.active && window.sim.panels.active.id === 'missions')`);
  check(reopened === true, 'F4 must reopen the missions dialog for the V2 flow', failures);

  const flow = await evaluate(`(() => {
    const sim = window.sim;
    const v2 = sim.v2Challenges;
    const panel = sim.missionsPanel.panel;
    const status = () => panel.status.textContent;
    const director = sim.missions.director;
    const progress = sim.missions.progress;
    const doc = document;
    const out = { attempts: [] };
    const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const dayStartMs = Date.UTC(2026, 11, 17) - 120 * 60_000;
    const calendarDay = {
      timeZone: 'Europe/Athens',
      localDate: '2026-12-17',
      dayStartMs,
      dayLengthMs: 86_400_000,
      utcOffsetMinutes: 120,
      observedAtMs: dayStartMs + 3_600_000,
    };
    director.advance(1800);
    let offer = director.readModel().activeOffer;
    let attempts = 0;
    while (attempts < 12) {
      attempts++;
      if (!offer) {
        doc.getElementById('missions-challenge-request-offer').click();
        out.attempts.push({ step: 'request', status: status() });
        offer = director.readModel().activeOffer;
      }
      if (offer && offer.templateId.startsWith('challenge-v2-')) break;
      if (offer) {
        doc.getElementById('missions-challenge-decline').click();
        const cooldown = director.readModel().cooldownUntilTick;
        director.advance(cooldown + 1);
        out.attempts.push({ step: 'decline-v1', templateId: offer.templateId, status: status() });
        offer = null;
      }
    }
    out.offerAttempts = attempts;
    out.offerFound = Boolean(offer);
    if (!offer) {
      out.error = 'no V2 offer selected after ' + attempts + ' attempts';
      return out;
    }
    out.offer = {
      templateId: offer.templateId,
      family: offer.family,
      title: offer.title,
      thresholdKey: offer.plan ? offer.plan.thresholds.thresholdKey : null,
      thresholdUnit: offer.plan ? offer.plan.thresholds.thresholdUnit : null,
      thresholdValue: offer.plan ? offer.plan.thresholds.thresholdValue : null,
      domTemplateId: doc.getElementById('missions-challenge-offer').getAttribute('data-template-id'),
      domText: doc.getElementById('missions-challenge-offer').textContent,
      status: status(),
    };
    out.templatesBeforeFlow = doc.querySelectorAll('#missions-challenge-templates [data-template-id]').length;
    out.balanceBefore = progress.readModel().balanceMicroXp;
    out.entriesBefore = progress.readModel().entries.length;

    doc.getElementById('missions-challenge-accept').click();
    const accepted = director.readModel().activeInstance;
    out.acceptStatus = status();
    out.accepted = {
      ok: Boolean(accepted),
      state: accepted ? accepted.state : null,
      templateId: accepted ? accepted.templateId : null,
      domTemplateId: doc.getElementById('missions-challenge-instance').getAttribute('data-template-id'),
      balanceAfterAccept: progress.readModel().balanceMicroXp,
    };
    const duplicateAccept = panel.sendIntent('challengeAccept', {});
    out.duplicateAccept = { code: duplicateAccept.code, duplicate: duplicateAccept.duplicate, status: status() };
    director.activateInstance();
    const active = director.readModel().activeInstance;
    const template = v2.catalog.template(active.templateId);
    const plan = active.plan;
    const zoneId = plan.zones[0].zoneId;
    const v = plan.thresholds.thresholdValue;
    const key = plan.thresholds.thresholdKey;
    const buildObs = (index, tick) => {
      const common = { tick, zoneId };
      switch (key) {
        case 'pedestrian_clearance':
          return { kind: 'PEDESTRIAN_INTERACTION', ...common, pedestrianId: 'probe-ped-' + index, clearanceM: v + 0.5, speedMps: 2, yieldObserved: true };
        case 'crosswalk_approach_speed':
          return { kind: 'PEDESTRIAN_INTERACTION', ...common, pedestrianId: 'probe-ped-' + index, clearanceM: 2, speedMps: Math.max(0, v - 0.5), yieldObserved: true };
        case 'pedestrian_yield_probability':
          return { kind: 'PEDESTRIAN_INTERACTION', ...common, pedestrianId: 'probe-ped-' + index, clearanceM: 2, speedMps: 2, yieldObserved: true };
        case 'hazard_reaction_delay':
          return { kind: 'HAZARD_SAMPLE', ...common, hazardId: 'probe-haz-' + index, reactionDelayS: Math.max(0, v - 0.1), clearanceM: 2, brakeIntensity: 1 };
        case 'obstacle_clearance':
          return { kind: 'HAZARD_SAMPLE', ...common, hazardId: 'probe-haz-' + index, reactionDelayS: 0.2, clearanceM: v + 0.3, brakeIntensity: 1 };
        case 'emergency_brake_intensity':
          return { kind: 'HAZARD_SAMPLE', ...common, hazardId: 'probe-haz-' + index, reactionDelayS: 0.2, clearanceM: 2, brakeIntensity: Math.min(1, v + 0.1) };
        case 'reroute_patience':
          return { kind: 'ROUTE_SAMPLE', ...common, routeId: 'probe-route-' + index, phase: 'REROUTE', waitS: Math.max(0, v - 1), durationS: 1, turnCount: 1, travelTimeS: 1 };
        case 'reverse_recovery_duration':
          return { kind: 'ROUTE_SAMPLE', ...common, routeId: 'probe-route-' + index, phase: 'RECOVERY', waitS: 0, durationS: Math.max(0, v - 0.1), turnCount: 1, travelTimeS: 1 };
        case 'route_turn_penalty':
          return { kind: 'ROUTE_SAMPLE', ...common, routeId: 'probe-route-' + index, phase: 'ROUTE', waitS: 0, durationS: 1, turnCount: 2, travelTimeS: v * 0.8 };
        case 'yellow_stop_probability':
          return { kind: 'SIGNAL_SAMPLE', ...common, signalId: 'probe-sig-' + index, state: 'YELLOW', stopped: true, launchAccelerationMps2: 1, waitS: 1 };
        case 'green_launch_acceleration':
          return { kind: 'SIGNAL_SAMPLE', ...common, signalId: 'probe-sig-' + index, state: 'GREEN', stopped: false, launchAccelerationMps2: Math.max(0, v - 0.2), waitS: 1 };
        case 'allway_stop_patience':
          return { kind: 'SIGNAL_SAMPLE', ...common, signalId: 'probe-sig-' + index, state: 'ALLWAY_STOP', stopped: true, launchAccelerationMps2: 0, waitS: v + 0.5 };
        case 'pickup_approach_speed':
          return { kind: 'SERVICE_STOP_SAMPLE', ...common, stopId: 'probe-stop-' + index, phase: 'APPROACH', speedMps: Math.max(0, v - 0.5), dwellS: 0, accelScale: 0.85 };
        case 'pickup_dwell_time':
          return { kind: 'SERVICE_STOP_SAMPLE', ...common, stopId: 'probe-stop-' + index, phase: 'DWELL', speedMps: 0, dwellS: v + 0.5, accelScale: 0.85 };
        case 'occupied_acceleration_scale':
          return { kind: 'SERVICE_STOP_SAMPLE', ...common, stopId: 'probe-stop-' + index, phase: 'DEPART', speedMps: 1, dwellS: 0, accelScale: Math.max(0, v * 0.8) };
        default:
          throw new Error('no probe observation builder for ' + key);
      }
    };
    const observations = Array.from({ length: plan.target }, (_, index) => (
      buildObs(index, plan.startTick + 10 + index * 5)
    ));
    const completed = director.evaluateInstance(observations, { calendarDay });
    out.completed = {
      ok: completed.ok,
      status: completed.status,
      state: completed.state,
      reason: completed.terminalReason,
      rewardStatus: completed.reward ? completed.reward.status : null,
      rewardGranted: completed.rewardGranted,
      rewardKey: completed.rewardKey,
      creditedXp: completed.creditedXp,
      xpDelta: completed.xpDelta,
      recordKey: completed.recordOutcome ? completed.recordOutcome.recordKey : null,
      recordOutcome: completed.recordOutcome ? completed.recordOutcome.outcome : null,
      reactionTone: completed.reaction ? completed.reaction.tone : null,
      reactionXpDelta: completed.reaction ? completed.reaction.xpDelta : null,
      reactionPenalty: completed.reaction ? completed.reaction.penalty : null,
      verdictStatus: completed.verdict ? completed.verdict.status : null,
      verdictThresholdKey: completed.verdict ? completed.verdict.details.thresholdKey : null,
      verdictThresholdUnit: completed.verdict ? completed.verdict.details.thresholdUnit : null,
    };
    const lastTick = panel.stats().lastOutcome && Number.isInteger(panel.stats().lastOutcome.tick)
      ? panel.stats().lastOutcome.tick : 0;
    panel.refresh(Math.max(lastTick, director.readModel().simulatedTick) + 12);
    const records = [...document.querySelectorAll('#missions-challenge-records [data-record-key]')];
    out.afterCompletion = {
      balance: progress.readModel().balanceMicroXp,
      entries: progress.readModel().entries.length,
      debits: progress.readModel().debits,
      recordRows: records.length,
      recordKeys: records.map((row) => row.getAttribute('data-record-key')),
      recordTemplateIds: records.map((row) => row.getAttribute('data-template-id')),
      lastResultTemplateId: doc.getElementById('missions-challenge-last-result')
        ? doc.getElementById('missions-challenge-last-result').getAttribute('data-template-id') : null,
      lastResultText: doc.getElementById('missions-challenge-last-result')
        ? doc.getElementById('missions-challenge-last-result').textContent : '',
      recordsText: doc.getElementById('missions-challenge-records').textContent,
      summaryRecords: doc.getElementById('missions-challenges-summary').getAttribute('data-records-count'),
      templateRows: doc.querySelectorAll('#missions-challenge-templates [data-template-id]').length,
    };
    const duplicateEval = director.evaluateInstance([], { calendarDay });
    out.duplicateEval = {
      duplicate: duplicateEval.duplicate,
      entries: progress.readModel().entries.length,
      balance: progress.readModel().balanceMicroXp,
    };

    // Wrong-unit validation and preflight refusals fail closed.
    const rawTemplate = JSON.parse(JSON.stringify(v2.validateTemplate(v2.templates[0]).template));
    rawTemplate.criteria.thresholdUnit = 'km/h';
    const wrongUnit = v2.validateTemplate(rawTemplate);
    const probePlan = v2.planAttempt('challenge-v2-pedestrian-clearance', 20261217, {
      startTick: 1000,
      zones: [{ zoneId: 'zone-service-1', zoneType: 'SERVICE' }],
      catalog: v2.catalog,
    });
    const probeContext = {
      sessionKind: 'ACADEMY',
      capabilities: ['SERVICE_ZONES', 'CROSSING_CONTEXT', 'ROUTING_CONTEXT', 'SIGNAL_CONTEXT', 'HAZARD_CONTEXT', 'SERVICE_STOP_CONTEXT'],
      parameterKeys: [],
      zones: [{ zoneId: 'zone-service-1', zoneType: 'SERVICE' }],
      routePlan: { status: 'READY', laneCount: 6, costSeconds: 12 },
    };
    const preflightRefusal = v2.preflight(probePlan, probeContext);
    out.refusals = {
      wrongUnitOk: wrongUnit.ok,
      wrongUnitReason: wrongUnit.reason,
      preflightOk: preflightRefusal.ok,
      preflightReason: preflightRefusal.reason,
      preflightGaps: preflightRefusal.gaps,
    };

    // Real panel refusal shown in the status region (cooldown active after completion).
    const refused = panel.sendIntent('challengeRequestOffer', {});
    out.panelRefusal = {
      ok: refused.ok,
      code: refused.code,
      reason: refused.reason,
      status: status(),
    };
    out.globalAdds = { ...window.__v2ChallengeProbe.globalAdds };
    out.templateRowsAfterFlow = doc.querySelectorAll('#missions-challenge-templates [data-template-id]').length;
    return out;
  })()`);

  check(flow.offerFound === true, `V2 offer flow must obtain a V2 template offer: ${flow.error ?? ''}`, failures);
  if (flow.offerFound) {
    check(flow.offer.templateId.startsWith('challenge-v2-')
      && flow.offer.domTemplateId === flow.offer.templateId
      && flow.offer.domText.includes('Premise:')
      && flow.offer.domText.includes('Deadline tick:')
      && flow.offer.thresholdKey && flow.offer.thresholdUnit,
    'V2 offer must be rendered with its real template, premise, deadline and threshold key/unit', failures);
    check(flow.accepted.ok === true && flow.accepted.state === 'ACCEPTED'
      && flow.accepted.templateId === flow.offer.templateId
      && flow.accepted.domTemplateId === flow.offer.templateId
      && flow.accepted.balanceAfterAccept === flow.balanceBefore,
    'panel Accept must accept the V2 offer without changing XP', failures);
    check(flow.duplicateAccept.code === 'DUPLICATE' && flow.duplicateAccept.duplicate === true
      && flow.duplicateAccept.status.includes('DUPLICATE'),
    'duplicate Accept must show real DUPLICATE through the panel', failures);
    check(flow.completed.ok === true && flow.completed.status === 'COMPLETED'
      && flow.completed.state === 'COMPLETED' && flow.completed.verdictStatus === 'COMPLETED'
      && flow.completed.verdictThresholdKey === flow.offer.thresholdKey
      && flow.completed.verdictThresholdUnit === flow.offer.thresholdUnit,
    'real domain evaluation must complete the V2 attempt with the declared threshold key/unit', failures);
    check(flow.completed.rewardStatus === 'GRANTED' && flow.completed.rewardGranted === true
      && flow.completed.rewardKey === `challenge-reward(${flow.offer.family},2026-12-17)`
      && flow.completed.creditedXp === 100 && flow.completed.xpDelta === 100
      && flow.completed.reactionTone === 'CELEBRATION' && flow.completed.reactionXpDelta === 0
      && flow.completed.reactionPenalty === 'NONE',
    'V2 completion must grant the real family/day reward once with zero reaction XP delta/penalty', failures);
    check(flow.completed.recordOutcome === 'NEW_RECORD' && typeof flow.completed.recordKey === 'string'
      && flow.completed.recordKey === `${flow.offer.templateId}@v1`,
    'V2 completion must create the real personal record keyed by templateId/version', failures);
    check(flow.afterCompletion.entries === flow.entriesBefore + 1
      && flow.afterCompletion.balance === flow.balanceBefore + 100 * 1_000_000
      && flow.afterCompletion.debits === 0,
    'V2 completion must credit XP exactly once with no debit path', failures);
    check(flow.afterCompletion.recordRows === 1
      && flow.afterCompletion.recordKeys[0] === flow.completed.recordKey
      && flow.afterCompletion.recordTemplateIds[0] === flow.offer.templateId
      && flow.afterCompletion.summaryRecords === '1'
      && flow.afterCompletion.recordsText.includes(flow.offer.templateId)
      && flow.afterCompletion.lastResultTemplateId === flow.offer.templateId
      && flow.afterCompletion.lastResultText.includes('COMPLETED')
      && flow.afterCompletion.lastResultText.includes('Reward')
      && flow.afterCompletion.lastResultText.includes('Reaction:'),
    'panel must display the real V2 completed result and one record without duplicates', failures);
    check(flow.afterCompletion.templateRows === 27 && flow.templateRowsAfterFlow === 27,
      'panel must keep 27 unique template rows after the V2 flow', failures);
    check(flow.duplicateEval.duplicate === true
      && flow.duplicateEval.entries === flow.afterCompletion.entries
      && flow.duplicateEval.balance === flow.afterCompletion.balance,
    'duplicate evaluate must not credit extra XP or add records', failures);
    check(flow.refusals.wrongUnitOk === false && flow.refusals.wrongUnitReason === 'UNIT_MISMATCH',
      'wrong-unit V2 template must be refused with closed UNIT_MISMATCH', failures);
    check(flow.refusals.preflightOk === false
      && flow.refusals.preflightReason === 'PARAMETER_KEY_UNAVAILABLE'
      && Array.isArray(flow.refusals.preflightGaps)
      && flow.refusals.preflightGaps.includes('PARAMETER_KEY:pedestrian_clearance'),
    'V2 preflight must refuse missing parameter-key context with closed gap', failures);
    check(flow.panelRefusal.ok === false && typeof flow.panelRefusal.code === 'string'
      && flow.panelRefusal.status.includes(flow.panelRefusal.code),
    'real panel offer refusal must be shown in the dialog status region', failures);
    check(flow.globalAdds.window === 0 && flow.globalAdds.document === 0,
      'V2 challenge panel flow must add zero global listeners', failures);
  }

  // Close through Escape at the end and verify restored state/focus.
  await pressKey('Escape', 'Escape', 27);
  const closedFinal = await waitUntilExpression(`(() => {
    const active = window.sim.panels.active;
    const panel = window.sim.missionsPanel.panel;
    if (active || panel.isOpen) return null;
    return { paused: window.sim.params.paused };
  })()`);
  check(Boolean(closedFinal) && closedFinal.paused === false,
    'final Escape must close the dialog and restore unpaused driving', failures);

  const truthfulness = await evaluate(`(() => {
    const text = document.getElementById('missions-section-challenges').textContent;
    return {
      forbidden: /(?:\\bpenalt|pierdere|penaliz|XP loss|lost XP|will lose)/i.test(text),
      globalAdds: { ...window.__v2ChallengeProbe.globalAdds },
    };
  })()`);
  check(truthfulness.forbidden === false, 'final challenge panel text must not promise XP loss or penalties', failures);
  check(truthfulness.globalAdds.window === 0 && truthfulness.globalAdds.document === 0,
    'whole V2 challenges probe flow must add zero global listeners', failures);

  const after = await evaluate(`(async () => {
    const before = window.sim.data().frames;
    await new Promise((resolveWait) => setTimeout(resolveWait, 400));
    const data = window.sim.data();
    return { before, after: data.frames, paused: window.sim.params.paused };
  })()`);
  check(after.after > after.before && after.paused === false,
    'live browser game must keep advancing frames after V2 challenge actions', failures);

  const result = {
    ready,
    initial,
    opened,
    closedAfterEscape,
    closedCheck,
    flow,
    closedFinal,
    truthfulness,
    liveGameAfter: after,
    failures,
    consoleErrors: errors.slice(0, 5),
  };
  console.log('v2 challenges probe:', JSON.stringify(result, null, 2));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 3).join(' | '));
  if (errors.length) console.error('console errors:', errors.slice(0, 5).join(' | '));

  if (!failures.length && !errors.length) {
    console.log('✓ V2 challenges / composed catalog browser probe passed');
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
