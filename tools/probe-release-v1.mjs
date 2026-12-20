#!/usr/bin/env node
/**
 * PBI 358 — final V1 release verification probe (board/evidence audit,
 * cross-domain browser flows and real budget measurements).
 *
 * Runs without dependencies or a bundler:
 *   1. audits PBI 288–354 physically in PBI/Done with valid evidence JSON and
 *      no Done task (288–356) missing evidence;
 *   2. audits public/assets/packs/manifest.json against the published V1 asset
 *      footprint (10 packs, 192 meshes, 524,227 vertices, 13,861,885 bytes);
 *   3. boots the real `/?test` build in an isolated headless Chrome profile
 *      (fresh temporary user-data-dir/DB, unique local ports) and verifies:
 *      - ?test API handles and sim.data() backward-compatible fields;
 *      - free drive with real key input, frames advancing and frame timing;
 *      - real Enter race flow, pause/resume and KeyX return to free drive;
 *      - F2 LEARNING/profile dialog, KeyN Fleet/Rides dialog, native Company
 *        and KPIs/City triggers, F4 Missions/progress dialog;
 *      - real economy quote -> settlement -> duplicate -> KPI -> HUD, and real
 *        company fixed-cost/ride-cost facts with negative-profit panel readout;
 *      - real daily-claim refusal and challenge offer/accept/fail lifecycle
 *        with unchanged XP balance (no XP-loss path);
 *      - real .sdasave export/preview/tamper refusal/confirmed import/repeat
 *        import over IndexedDB, pause Save row dialog presence, real durable
 *        row counts/bytes and navigator.storage.estimate();
 *      - real destructible break via applyImpact -> bus DESTRUCTIBLE_BROKEN ->
 *        feedback reaction/HUD -> world reset, with zero progression/ledger
 *        writes and forbidden-copy checks;
 *      - zero console/runtime errors (pre-existing Three.js shader warnings are
 *        recorded separately) and frames advancing after resume;
 *   4. measures real renderer/boot/free-drive/memory/storage budgets and saves
 *      artifacts/release-v1.json (git-ignored) for reproducibility.
 *
 *   node tools/probe-release-v1.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-release-v1.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_RELEASE_V1_PORT || 5250);
const DEBUG_PORT = Number(process.env.PROBE_RELEASE_V1_DEBUG_PORT || 9390);
const BASE = `http://127.0.0.1:${PORT}`;
const ARTIFACTS = join(root, 'artifacts');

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

function canonical(value) {
  return JSON.stringify(value);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

function frameStats(samples) {
  const usable = samples.filter((value) => Number.isFinite(value) && value > 0);
  if (usable.length === 0) return { count: 0 };
  const sorted = [...usable].sort((a, b) => a - b);
  const total = usable.reduce((sum, value) => sum + value, 0);
  const avg = total / usable.length;
  return {
    count: usable.length,
    sampledMs: Math.round(total * 10) / 10,
    avgFps: Math.round((1000 / avg) * 10) / 10,
    frameMsAvg: Math.round(avg * 100) / 100,
    frameMsP50: Math.round(percentile(sorted, 0.50) * 100) / 100,
    frameMsP95: Math.round(percentile(sorted, 0.95) * 100) / 100,
    frameMsP99: Math.round(percentile(sorted, 0.99) * 100) / 100,
    frameMsMin: Math.round(sorted[0] * 100) / 100,
    frameMsMax: Math.round(sorted[sorted.length - 1] * 100) / 100,
  };
}

async function auditBoardAndEvidence() {
  const listMd = async (column) => {
    try {
      return (await readdir(join(root, 'PBI', column))).filter((name) => name.endsWith('.md')).sort();
    } catch {
      return [];
    }
  };
  const doneFiles = await listMd('Done');
  const todoFiles = await listMd('To Do');
  const progressFiles = await listMd('In Progress');
  const doneById = new Map(doneFiles.map((file) => [file.split('-')[0], file]));
  const todoIds = new Set(todoFiles.map((file) => file.split('-')[0]));
  const progressIds = new Set(progressFiles.map((file) => file.split('-')[0]));
  const v1Ids = Array.from({ length: 67 }, (_, index) => String(288 + index));
  const evidenceFiles = (await readdir(join(root, 'PBI', 'evidence')))
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.replace(/\.json$/, ''))
    .sort();
  const evidenceSet = new Set(evidenceFiles);

  const gaps = {
    missingV1Done: [],
    v1InTodo: [],
    v1InProgress: [],
    wrongStatus: [],
    missingCompletedAt: [],
    missingEvidence: [],
    invalidEvidence: [],
    doneWithoutEvidence: [],
    evidenceWithoutDone: [],
  };
  let validatedV1Evidence = 0;
  for (const id of v1Ids) {
    const file = doneById.get(id);
    if (!file) {
      gaps.missingV1Done.push(id);
      continue;
    }
    const text = await readFile(join(root, 'PBI', 'Done', file), 'utf8');
    const frontmatter = text.split('---')[1] || '';
    if (!/status:\s*"?Done"?/.test(frontmatter)) gaps.wrongStatus.push(id);
    if (!/completed_at:\s*"\d{4}-\d{2}-\d{2}T/.test(frontmatter)) gaps.missingCompletedAt.push(id);
    const evidencePath = join(root, 'PBI', 'evidence', `${id}.json`);
    if (!existsSync(evidencePath)) {
      gaps.missingEvidence.push(id);
      continue;
    }
    try {
      const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
      const valid = evidence.id === id
        && evidence.criteriaSatisfied === true
        && typeof evidence.result === 'string' && evidence.result.trim().length > 0
        && typeof evidence.limitations === 'string'
        && Array.isArray(evidence.checks) && evidence.checks.length > 0
        && evidence.checks.every((argv) => Array.isArray(argv) && argv.length > 0
          && argv.every((part) => typeof part === 'string' && part.length > 0));
      if (valid) validatedV1Evidence += 1;
      else gaps.invalidEvidence.push(id);
    } catch {
      gaps.invalidEvidence.push(id);
    }
  }
  for (const id of todoIds) if (Number(id) >= 288 && Number(id) <= 354) gaps.v1InTodo.push(id);
  for (const id of progressIds) if (Number(id) >= 288 && Number(id) <= 354) gaps.v1InProgress.push(id);
  for (const [id] of doneById) {
    if (!evidenceSet.has(id)) gaps.doneWithoutEvidence.push(id);
  }
  for (const id of evidenceFiles) {
    if (!doneById.has(id)) gaps.evidenceWithoutDone.push(id);
  }
  const gapCount = Object.values(gaps).reduce((sum, list) => sum + list.length, 0);
  return {
    scope: 'V1 PBI 288–354 (V2 355–356 and release 357–359 excluded from V1 gap checks)',
    v1Total: v1Ids.length,
    v1Done: v1Ids.filter((id) => doneById.has(id)).length,
    validatedV1Evidence,
    v1InTodo: gaps.v1InTodo,
    v1InProgress: gaps.v1InProgress,
    allDoneTaskFiles: doneFiles.length,
    allEvidenceFiles: evidenceFiles.length,
    doneIds: [...doneById.keys()].sort(),
    evidenceIds: evidenceFiles,
    otherDone: [...doneById.keys()].filter((id) => Number(id) > 354).sort(),
    otherEvidence: evidenceFiles.filter((id) => Number(id) > 354),
    gaps,
    gapCount,
    todoIds: [...todoIds].sort(),
    progressIds: [...progressIds].sort(),
  };
}

async function auditManifest() {
  const manifest = JSON.parse(await readFile(join(root, 'public', 'assets', 'packs', 'manifest.json'), 'utf8'));
  const packs = manifest.packs || [];
  const total = {
    packs: packs.length,
    meshes: packs.reduce((sum, pack) => sum + (pack.meshes ? pack.meshes.length : 0), 0),
    vertices: packs.reduce((sum, pack) => sum + (pack.vertices || 0), 0),
    triangles: packs.reduce((sum, pack) => sum + (pack.triangles || 0), 0),
    bytes: packs.reduce((sum, pack) => sum + (pack.bytes || 0), 0),
  };
  const expected = {
    packs: 10,
    meshes: 192,
    vertices: 524227,
    triangles: 576041,
    bytes: 13861885,
  };
  return {
    manifestPath: 'public/assets/packs/manifest.json',
    ...total,
    expected,
    matchesPublished: Object.keys(expected).every((key) => total[key] === expected[key]),
  };
}

async function main() {
  const failures = [];
  const board = await auditBoardAndEvidence();
  check(board.gapCount === 0,
    `PBI/evidence audit gaps: ${JSON.stringify(board.gaps)}`, failures);
  check(board.v1Done === 67 && board.validatedV1Evidence === 67,
    `V1 coverage must be 67/67 Done with 67 valid evidence files (got ${board.v1Done}/${board.validatedV1Evidence})`,
    failures);
  check(board.allDoneTaskFiles === board.allEvidenceFiles,
    `every Done task must have an evidence file (${board.allDoneTaskFiles} Done vs ${board.allEvidenceFiles} evidence)`,
    failures);

  const manifest = await auditManifest();
  check(manifest.matchesPublished,
    `asset manifest must match published footprint ${JSON.stringify(manifest.expected)} (got ${JSON.stringify(manifest)})`,
    failures);

  const chrome = await findChrome();
  if (!chrome) throw new Error('No Chrome/Chromium found. Set CHROME_PATH.');

  const server = spawn(process.execPath, [join(root, 'tools', 'serve.mjs')], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  server.stderr.on('data', (chunk) => process.stderr.write(chunk));
  await waitFor(`${BASE}/`);

  const profile = await mkdtemp(join(tmpdir(), 'eden-release-v1-probe-'));
  const browser = spawn(chrome, [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--mute-audio',
    '--enable-unsafe-swiftshader',
    '--enable-precise-memory-info',
    '--window-size=1280,720',
    '--force-device-scale-factor=1',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${profile}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore'] });

  let ws = null;
  let exitCode = 1;
  let report = null;
  const cleanup = async (code) => {
    try { ws?.close(); } catch {}
    try { browser.kill(); } catch {}
    try { server.kill(); } catch {}
    await rm(profile, { recursive: true, force: true }).catch(() => {});
    exitCode = code;
  };
  process.on('SIGINT', () => { cleanup(130).finally(() => process.exit(130)); });

  try {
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

    ws = new WebSocket(page.webSocketDebuggerUrl);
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
    const waitUntilExpression = async (expression, timeoutMs = 12000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const value = await evaluate(expression).catch(() => null);
        if (value) return value;
        await sleep(80);
      }
      return null;
    };
    const metricsSnapshot = async () => {
      const response = await send('Performance.getMetrics');
      const metrics = {};
      for (const entry of response.result?.metrics || []) metrics[entry.name] = entry.value;
      return metrics;
    };

    await send('Runtime.enable');
    await send('Page.enable');
    await send('Performance.enable');
    const navStart = Date.now();
    await send('Page.navigate', { url: `${BASE}/?test` });
    let ready = null;
    const readyDeadline = Date.now() + 120000;
    while (Date.now() < readyDeadline) {
      if (errors.length) break;
      ready = await evaluate(`(() => {
        if (!window.sim || typeof window.sim.data !== 'function') return null;
        const data = window.sim.data();
        if (!(data.frames > 2) || !document.getElementById('loading').hidden) return null;
        return { frames: data.frames, tick: data.tick, pageNowMs: performance.now() };
      })()`).catch(() => null);
      if (ready) break;
      await sleep(100);
    }
    const bootWallMs = Date.now() - navStart;
    if (!ready) {
      for (const error of errors.slice(0, 8)) console.error('console:', error);
      throw new Error('Game did not reach a ready first frame');
    }

    const environment = await evaluate(`(() => {
      const sim = window.sim;
      const gl = sim.renderer.getContext();
      const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
      const nav = performance.getEntriesByType('navigation')[0] || null;
      const paints = performance.getEntriesByType('paint').map((entry) => ({
        name: entry.name,
        startTime: Math.round(entry.startTime * 100) / 100,
      }));
      const memory = performance.memory ? {
        usedJSHeapSize: performance.memory.usedJSHeapSize,
        totalJSHeapSize: performance.memory.totalJSHeapSize,
        jsHeapSizeLimit: performance.memory.jsHeapSizeLimit,
      } : null;
      const glCanvas = document.getElementById('gl');
      const data = sim.data();
      return {
        userAgent: navigator.userAgent,
        platform: navigator.platform,
        hardwareConcurrency: navigator.hardwareConcurrency ?? null,
        deviceMemory: navigator.deviceMemory ?? null,
        navigatorGpu: typeof navigator.gpu === 'object' && navigator.gpu !== null,
        viewport: {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          outerWidth: window.outerWidth,
          outerHeight: window.outerHeight,
          devicePixelRatio: window.devicePixelRatio,
          screenWidth: screen.width,
          screenHeight: screen.height,
          glCanvasCssWidth: glCanvas ? glCanvas.clientWidth : null,
          glCanvasCssHeight: glCanvas ? glCanvas.clientHeight : null,
          renderTargetWidth: data.width,
          renderTargetHeight: data.height,
        },
        threeRevision: window.THREE && window.THREE.REVISION ? window.THREE.REVISION : null,
        renderer: {
          opticsMode: data.mode,
          mode: data.mode,
          isWebGL2: gl instanceof WebGL2RenderingContext,
          glVersion: gl.getParameter(gl.VERSION),
          glVendor: debugInfo ? gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
          glRenderer: debugInfo ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
          maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
        },
        navigation: nav ? {
          responseStartMs: Math.round(nav.responseStart * 100) / 100,
          domContentLoadedEventEndMs: Math.round(nav.domContentLoadedEventEnd * 100) / 100,
          loadEventEndMs: Math.round(nav.loadEventEnd * 100) / 100,
          durationMs: Math.round(nav.duration * 100) / 100,
        } : null,
        paints,
        memory,
        data,
        pageNowMs: performance.now(),
      };
    })()`);

    // 1. ?test API handles and backward-compatible sim.data() keys.
    const api = await evaluate(`(() => {
      const sim = window.sim;
      const required = [
        'params', 'options', 'race', 'action', 'pause', 'notice', 'controls', 'keys', 'state',
        'car', 'studio', 'cinema', 'started', 'autopilot', 'modes', 'fleetActors', 'trafficAdapter',
        'passengers', 'passengerMarkers', 'ui', 'panels', 'settings', 'settingsPanel', 'learning',
        'learningPanel', 'learningUi', 'learningNotifications', 'missions', 'missionsPanel',
        'missionsUi', 'fleetUi', 'fleetPanel', 'taxiHud', 'selectFleetVehicle', 'hasActiveRide',
        'economy', 'economyHud', 'kpiPanel', 'kpiUi', 'cityPanel', 'cityUi', 'consequenceHud',
        'company', 'companyPanel', 'companyUi', 'checkpoints', 'persistence', 'savefile',
        'v2Contexts', 'decorCheckpointAdapter', 'decorReset', 'destructionFeedback',
        'destructionReplay', 'data', 'studioControls', 'layers', 'train', 'wyrm', 'population',
        'tidal', 'arcology', 'biome', 'props', 'scene', 'renderer', 'camera', 'resetAt', 'surface',
        'life', 'city', 'streets', 'optics', 'driver', 'probeRT', 'envRT', 'advance', 'sync',
        'atlas', 'hud', 'events', 'scheduler', 'destructible', 'taxiService', 'taxiDrive',
      ];
      const missing = required.filter((name) => !(name in sim) || sim[name] === undefined);
      const functions = [
        'data', 'action', 'pause', 'notice', 'selectFleetVehicle', 'hasActiveRide', 'resetAt',
        'advance', 'sync',
      ];
      const missingFunctions = functions.filter((name) => typeof sim[name] !== 'function');
      const data = sim.data();
      const dataKeys = [
        'serpent', 'mode', 'width', 'height', 'fps', 'p99', 'frames', 'draw', 'tris', 'clock',
        'tick', 'x', 'z', 'v', 'yaw', 'wet', 'rain', 'race', 'rank', 'traffic', 'trafficSource',
        'trafficDrawn', 'trafficPresentation', 'fleet', 'fleetPlayerVehicleId', 'passengerPhase',
        'passengerOccupancy', 'passengerVisible', 'passengerRideId', 'passengerReset',
        'passengerMarkers', 'passengerMarkerPool', 'taxiRidesActive', 'taxiMode',
        'taxiRevenueMinorUnits',
      ];
      const missingDataKeys = dataKeys.filter((name) => !(name in data) || data[name] === undefined);
      const panelTriggers = [...document.querySelectorAll('#panel-triggers button')].map((button) => ({
        id: button.id,
        label: button.textContent.trim(),
        type: button.getAttribute('type'),
      }));
      return {
        missing,
        missingFunctions,
        missingDataKeys,
        handleCount: required.length,
        dataKeys: Object.keys(data),
        panelTriggers,
        persistenceUiPresent: Boolean(sim.persistenceUi && sim.persistenceUi.panels
          && sim.persistenceUi.savePanel && sim.persistenceUi.loadPanel
          && sim.persistenceUi.profileExportPanel && sim.persistenceUi.profileImportPanel),
        v2ContextsPresent: Boolean(sim.v2Contexts && sim.v2Contexts.index && sim.v2Contexts.policy),
        fleetCounts: sim.fleetActors.counts(),
        collisionPhases: {
          learning: Boolean(sim.learning && sim.learning.barrier && sim.learningPanel),
          missions: Boolean(sim.missions && sim.missions.campaign && sim.missions.daily && sim.missionsPanel),
          economy: Boolean(sim.economy && sim.economy.clock && sim.economy.tariff && sim.economy.ledger && sim.economy.kpi),
          company: Boolean(sim.company && sim.company.finance && sim.company.evolution && sim.companyPanel),
          persistence: Boolean(sim.checkpoints && sim.persistence && sim.savefile && sim.persistenceUi),
          chaos: Boolean(sim.destructible && sim.destructionFeedback && sim.destructionReplay && sim.destructionHud),
        },
      };
    })()`);
    check(api.missing.length === 0, `missing ?test handles: ${api.missing.join(', ')}`, failures);
    check(api.missingFunctions.length === 0, `missing ?test functions: ${api.missingFunctions.join(', ')}`, failures);
    check(api.missingDataKeys.length === 0, `missing sim.data() keys: ${api.missingDataKeys.join(', ')}`, failures);
    check(api.persistenceUiPresent && api.v2ContextsPresent, 'persistence/v2 ?test handles must be present', failures);
    check(api.panelTriggers.some((trigger) => trigger.id === 'kpi-trigger' && trigger.label === 'KPIs')
      && api.panelTriggers.some((trigger) => trigger.id === 'city-trigger' && trigger.label === 'City')
      && api.panelTriggers.some((trigger) => trigger.id === 'fleet-trigger' && trigger.label === 'Fleet/Rides')
      && api.panelTriggers.some((trigger) => trigger.id === 'company-trigger' && trigger.label === 'Company'),
    `native panel triggers must be KPIs/City/Fleet-Rides/Company: ${JSON.stringify(api.panelTriggers)}`, failures);

    // 2. Free drive + frame timing sample with real keyboard input.
    const beforeFree = await evaluate(`(() => {
      const sim = window.sim;
      sim.keys.clear();
      sim.controls.gas = 0; sim.controls.brake = 0; sim.controls.turn = 0; sim.controls.handbrake = 0;
      if (sim.studio) { /* no-op: studio must remain off */ }
      sim.pause(false);
      return {
        frames: sim.data().frames,
        tick: sim.data().tick,
        x: sim.state.x,
        z: sim.state.z,
        race: sim.race.mode,
        paused: sim.params.paused,
        studio: sim.studio,
      };
    })()`);
    await key('keyDown', 'KeyW', 'w', 87);
    const freeSample = await evaluate(`(async () => {
      const sim = window.sim;
      const startData = sim.data();
      const startPose = { x: sim.state.x, z: sim.state.z };
      const keyHeld = sim.keys.has('KeyW');
      const samples = [];
      let last = performance.now();
      const started = last;
      await new Promise((resolveSample) => {
        const tickFrame = (now) => {
          samples.push(now - last);
          last = now;
          if (now - started < 2500) requestAnimationFrame(tickFrame);
          else resolveSample();
        };
        requestAnimationFrame(tickFrame);
      });
      const endData = sim.data();
      return {
        samples,
        keyHeld,
        startData,
        endData,
        startPose,
        endPose: { x: sim.state.x, z: sim.state.z },
        speed: sim.state.speed,
        keys: [...sim.keys],
        race: sim.race.mode,
        paused: sim.params.paused,
      };
    })()`);
    await key('keyUp', 'KeyW', 'w', 87);
    await sleep(40);
    const freeDrive = {
      before: beforeFree,
      keyHeld: freeSample.keyHeld,
      wallFramesDelta: freeSample.endData.frames - freeSample.startData.frames,
      simFramesDelta: freeSample.endData.frames - freeSample.startData.frames,
      tickDelta: freeSample.endData.tick - freeSample.startData.tick,
      speedMps: Math.round(freeSample.speed * 100) / 100,
      movedM: Math.round(Math.hypot(
        freeSample.endPose.x - freeSample.startPose.x,
        freeSample.endPose.z - freeSample.startPose.z,
      ) * 100) / 100,
      displayFps: freeSample.endData.fps,
      displayP99Ms: freeSample.endData.p99,
      race: freeSample.race,
      paused: freeSample.paused,
      frames: frameStats(freeSample.samples),
      dataStart: freeSample.startData,
      dataEnd: freeSample.endData,
    };
    check(beforeFree.race === 'free' && beforeFree.paused === false && beforeFree.studio === false,
      'initial state must be unpaused free drive with photo studio off', failures);
    check(freeSample.keyHeld === true, 'real KeyW keydown must reach sim.keys', failures);
    check(freeDrive.wallFramesDelta > 5 && freeDrive.tickDelta > 0,
      `free drive must advance frames/ticks (frames ${freeDrive.wallFramesDelta}, tick ${freeDrive.tickDelta})`, failures);
    check(freeDrive.speedMps > 1 && freeDrive.movedM > 1,
      `free drive acceleration must move the car (speed ${freeDrive.speedMps}, moved ${freeDrive.movedM})`, failures);
    check(freeDrive.frames.count > 5 && freeDrive.frames.avgFps > 0,
      `free drive frame sampling must record real frames (${JSON.stringify(freeDrive.frames)})`, failures);
    await evaluate('window.sim.keys.clear()');

    // 3. Real race flow + pause/resume + KeyX free drive.
    await pressKey('Enter', 'Enter', 13);
    const raceStarted = await waitUntilExpression(`(() => {
      const sim = window.sim;
      if (sim.race.mode === 'free' || !sim.started) return null;
      return { race: sim.race.mode, started: sim.started, paused: sim.params.paused };
    })()`, 8000);
    const raceRacing = await waitUntilExpression(`(() => {
      const sim = window.sim;
      if (sim.race.mode !== 'racing') return null;
      return { race: sim.race.mode };
    })()`, 12000);
    await key('keyDown', 'KeyW', 'w', 87);
    await sleep(1100);
    const raceDrive = await evaluate(`(() => {
      const sim = window.sim;
      return {
        race: sim.race.mode,
        rank: sim.race.rank,
        started: sim.started,
        speed: Math.round((sim.state.speed || 0) * 100) / 100,
        paused: sim.params.paused,
      };
    })()`);
    await key('keyUp', 'KeyW', 'w', 87);
    await pressKey('Escape', 'Escape', 27);
    const racePaused = await evaluate(`(() => ({ paused: window.sim.params.paused, race: window.sim.race.mode }))()`);
    await pressKey('Escape', 'Escape', 27);
    await sleep(120);
    const raceResumed = await evaluate(`(() => ({ paused: window.sim.params.paused }))()`);
    await pressKey('KeyX', 'x', 88);
    await sleep(180);
    const raceFree = await evaluate(`(() => ({ race: window.sim.race.mode, paused: window.sim.params.paused }))()`);
    const raceFlow = { started: raceStarted, racing: raceRacing, drive: raceDrive, paused: racePaused, resumed: raceResumed, free: raceFree };
    check(Boolean(raceStarted) && Boolean(raceRacing), `Enter must start a real sprint race (${JSON.stringify(raceFlow)})`, failures);
    check(raceDrive.race === 'racing' && raceDrive.started === true && raceDrive.speed > 1,
      `real race must reach racing with accelerating car (${JSON.stringify(raceDrive)})`, failures);
    check(racePaused.paused === true && raceResumed.paused === false,
      `Escape must pause/resume the race (${JSON.stringify({ racePaused, raceResumed })})`, failures);
    check(raceFree.race === 'free' && raceFree.paused === false,
      `KeyX must return to free drive (${JSON.stringify(raceFree)})`, failures);

    // 4. LEARNING/profile panel flow (open F2, real profile readout, Escape close).
    const xpBeforePanels = await evaluate(`window.sim.missions.progress.readModel().balanceMicroXp`);
    await pressKey('F2', 'F2', 113);
    const learningOpened = await waitUntilExpression(`(() => {
      const sim = window.sim;
      if (!sim.panels.active || sim.panels.active.id !== 'learning') return null;
      const panel = sim.learningPanel.panel;
      if (!panel || !panel.isOpen) return null;
      const dialog = panel.dialog;
      const state = sim.learning.barrier.getState();
      const text = dialog.textContent;
      const versionCount = sim.learning.store.listVersions().length;
      return {
        open: panel.isOpen,
        paused: sim.params.paused,
        role: dialog.getAttribute('role'),
        modal: dialog.getAttribute('aria-modal'),
        focusInside: dialog.contains(document.activeElement),
        profileId: state.profileId,
        activeVersionId: state.activeVersionId,
        profileField: (document.getElementById('learning-profile-id') || {}).textContent || '',
        activeField: (document.getElementById('learning-active-version') || {}).textContent || '',
        sections: dialog.querySelectorAll('[data-learning-section]').length,
        historyRows: document.querySelectorAll('#learning-history .learning-history-row').length,
        versionCount,
        textLength: text.length,
        forbidden: /(?:(?:^|[^a-z])-\\s*XP|XP\\s*loss|lost\\s+XP|will\\s+lose|\\bpenalt|pierdere|penaliz)/i.test(text),
        notificationsPresent: Boolean(document.getElementById('learning-notifications')),
      };
    })()`, 6000).catch(() => null);
    const learningDialog = learningOpened ? await evaluate(`(() => {
      const sim = window.sim;
      const state = sim.learning.barrier.getState();
      const panel = sim.learningPanel.panel;
      const dialog = panel.dialog;
      const text = dialog.textContent;
      return {
        profileId: state.profileId,
        activeVersionId: state.activeVersionId,
        profileField: (document.getElementById('learning-profile-id') || {}).textContent || '',
        activeField: (document.getElementById('learning-active-version') || {}).textContent || '',
        sections: dialog.querySelectorAll('[data-learning-section]').length,
        historyRows: document.querySelectorAll('#learning-history .learning-history-row').length,
        versionCount: sim.learning.store.listVersions().length,
        textLength: text.length,
        forbidden: /(?:(?:^|[^a-z])-\\s*XP|XP\\s*loss|lost\\s+XP|will\\s+lose|\\bpenalt|pierdere|penaliz)/i.test(text),
        notificationsPresent: Boolean(document.getElementById('learning-notifications')),
      };
    })()`) : null;
    await pressKey('Escape', 'Escape', 27);
    await sleep(120);
    const learningClosed = await evaluate(`(() => ({
      active: window.sim.panels.active ? window.sim.panels.active.id : null,
      open: window.sim.learningPanel.panel.isOpen,
      paused: window.sim.params.paused,
      xp: window.sim.missions.progress.readModel().balanceMicroXp,
    }))()`);
    const learningFlow = {
      opened: learningOpened ? { open: learningOpened.open, paused: learningOpened.paused, role: learningOpened.role, modal: learningOpened.modal, focusInside: learningOpened.focusInside } : null,
      dialog: learningDialog,
      closed: learningClosed,
    };
    check(Boolean(learningOpened) && learningOpened.role === 'dialog' && learningOpened.modal === 'true'
      && learningOpened.focusInside === true && learningOpened.paused === true,
    `F2 must open the accessible paused learning/profile dialog (${JSON.stringify(learningFlow.opened)})`, failures);
    check(Boolean(learningDialog) && learningDialog.profileId.length > 0
      && learningDialog.profileField.includes(learningDialog.profileId)
      && learningDialog.activeField.includes(learningDialog.activeVersionId)
      && learningDialog.sections >= 2 && learningDialog.versionCount >= 1
      && learningDialog.notificationsPresent === true && learningDialog.forbidden === false,
    `learning dialog must show real profile/version data and no forbidden wording (${JSON.stringify(learningDialog)})`, failures);
    check(learningClosed.active === null && learningClosed.open === false && learningClosed.xp === xpBeforePanels,
      `Escape must close learning dialog and leave XP unchanged (${JSON.stringify(learningClosed)})`, failures);

    // 5. Fleet/Rides dialog + live taxi/fleet read model.
    const fleetBaseline = await evaluate(`(() => {
      const sim = window.sim;
      return {
        counts: sim.fleetActors.counts(),
        taxiStats: sim.taxiService ? sim.taxiService.stats() : null,
        taxiHud: sim.taxiHud && typeof sim.taxiHud.readForHud === 'function' ? sim.taxiHud.readForHud() : null,
        data: sim.data(),
      };
    })()`);
    await evaluate(`document.getElementById('fleet-trigger').click()`);
    const fleetOpened = await waitUntilExpression(`(() => {
      const sim = window.sim;
      if (!sim.panels.active || sim.panels.active.id !== 'fleet') return null;
      const panel = sim.fleetPanel.panel;
      if (!panel || !panel.isOpen) return null;
      const dialog = panel.dialog;
      const rows = [...dialog.querySelectorAll('#fleet-table tbody tr[data-vehicle-id]')];
      const summary = document.getElementById('fleet-summary');
      return {
        open: panel.isOpen,
        paused: sim.params.paused,
        role: dialog.getAttribute('role'),
        modal: dialog.getAttribute('aria-modal'),
        focusInside: dialog.contains(document.activeElement),
        totalVehicles: summary ? summary.getAttribute('data-total-vehicles') : null,
        shownRows: summary ? summary.getAttribute('data-shown-rows') : null,
        rowCount: rows.length,
        taxiRows: rows.filter((row) => row.getAttribute('data-driver-kind') === 'TAXI').length,
        civilianRows: rows.filter((row) => row.getAttribute('data-driver-kind') === 'CIVILIAN').length,
        filters: dialog.querySelectorAll('[data-fleet-filter]').length,
        forbidden: /(?:(?:^|[^a-z])-\\s*XP|XP\\s*loss|lost\\s+XP|will\\s+lose|\\bpenalt|pierdere|penaliz)/i.test(dialog.textContent),
      };
    })()`, 6000);
    await pressKey('Escape', 'Escape', 27);
    await sleep(120);
    const fleetClosed = await evaluate(`(() => ({
      active: window.sim.panels.active ? window.sim.panels.active.id : null,
      open: window.sim.fleetPanel.panel.isOpen,
      paused: window.sim.params.paused,
    }))()`);
    const fleetFlow = { baseline: fleetBaseline, opened: fleetOpened, closed: fleetClosed };
    check(fleetBaseline.counts.vehicles === 64 && fleetBaseline.counts.taxis === 24
      && fleetBaseline.counts.civilians === 40,
    `live fleet must be 24 taxis + 40 civilians (${JSON.stringify(fleetBaseline.counts)})`, failures);
    check(Boolean(fleetBaseline.taxiStats) && fleetBaseline.taxiStats.healthConsistent === true
      && Boolean(fleetBaseline.taxiHud && fleetBaseline.taxiHud.ok === true),
    `live taxi service/HUD read model must be healthy (${JSON.stringify({ taxiStats: fleetBaseline.taxiStats, taxiHudOk: fleetBaseline.taxiHud && fleetBaseline.taxiHud.ok })})`,
    failures);
    check(Boolean(fleetOpened) && fleetOpened.role === 'dialog' && fleetOpened.modal === 'true'
      && fleetOpened.focusInside === true && fleetOpened.paused === true
      && fleetOpened.totalVehicles === '64' && fleetOpened.rowCount === 64
      && fleetOpened.taxiRows === 24 && fleetOpened.civilianRows === 40
      && fleetOpened.filters === 4 && fleetOpened.forbidden === false,
    `Fleet/Rides dialog must show all 64 live actors (${JSON.stringify(fleetOpened)})`, failures);
    check(fleetClosed.active === null && fleetClosed.open === false,
      `Escape must close Fleet/Rides dialog (${JSON.stringify(fleetClosed)})`, failures);

    // 6. Real economy flow + HUD; real company facts + panel.
    const economyFlow = await evaluate(`(async () => {
      const sim = window.sim;
      sim.pause(true);
      const economy = sim.economy;
      const tick = Math.max(sim.data().tick, economy.kpi.tick(), economy.ledger.tick(),
        Number.isFinite(economy.clock.tick) ? economy.clock.tick : 0);
      const quote = economy.tariff.quote({
        rideId: 'release-v1-ride-1',
        requestId: 'release-v1-request-1',
        taxiId: 'taxi:release:1',
        vehicleKind: 'TAXI',
        plannedDistanceM: 2500,
        referenceDurationSeconds: 120,
        tick,
      });
      const settled = economy.ledger.settle({
        rideId: 'release-v1-ride-1',
        state: 'COMPLETED',
        reason: null,
        tick,
        passengerAboard: true,
      });
      const duplicate = economy.ledger.settle({
        rideId: 'release-v1-ride-1',
        state: 'COMPLETED',
        reason: null,
        tick,
        passengerAboard: true,
      });
      const kpiSettlement = economy.kpi.applySettlement({
        rideId: 'release-v1-ride-1',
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
      economy.lastRide = settled.settlement;
      const revenueMinorUnits = settled.settlement.revenueMinorUnits;
      const formatted = (revenueMinorUnits / 100).toFixed(2) + ' SDA';
      sim.pause(false);
      const deadline = Date.now() + 5000;
      let hudText = '';
      while (Date.now() < deadline) {
        const hud = document.getElementById('economy-hud');
        hudText = hud ? hud.textContent : '';
        if (hudText.includes(formatted)) break;
        await new Promise((resolveWait) => setTimeout(resolveWait, 80));
      }
      sim.pause(true);
      return {
        tick,
        quoteStatus: quote.status,
        quoteFare: quote.quote ? quote.quote.fareMinorUnits : null,
        settlementStatus: settled.status,
        revenueMinorUnits,
        duplicateStatus: duplicate.status,
        duplicateFlag: duplicate.duplicate === true,
        kpiStatus: kpiSettlement.status,
        formatted,
        hudMatched: hudText.includes(formatted),
        hudSnippet: hudText.slice(0, 260),
        hudRole: document.getElementById('economy-hud') ? document.getElementById('economy-hud').getAttribute('role') : null,
        forbidden: /(?:(?:^|[^a-z])-\\s*XP|XP\\s*loss|lost\\s+XP|will\\s+lose|\\bpenalt|pierdere|penaliz|negative\\s+XP)/i.test(hudText),
      };
    })()`);
    check(economyFlow.quoteStatus === 'QUOTED' && economyFlow.settlementStatus === 'SETTLED'
      && economyFlow.duplicateStatus === 'DUPLICATE' && economyFlow.duplicateFlag === true
      && economyFlow.kpiStatus === 'ACCEPTED' && economyFlow.hudMatched === true
      && economyFlow.forbidden === false,
    `real economy quote/settlement/KPI must reach the live HUD (${JSON.stringify(economyFlow)})`, failures);

    const companySeed = await evaluate(`(() => {
      const sim = window.sim;
      sim.pause(true);
      const tick = Math.max(sim.data().tick, sim.company.finance.tick(), sim.company.evolution.tick());
      const evolution = sim.company.evolution;
      const finance = sim.company.finance;
      const fixed = evolution.applyFixedCosts({ tick });
      const ride = evolution.recordRideCost({
        rideId: 'release-v1-company-ride-1',
        tick,
        terminalState: 'COMPLETED',
        terminalReason: null,
        passengerAboard: true,
        revenueMinorUnits: 100_000,
        plannedDistanceM: 2500,
        incidentCount: 0,
        settlementId: 'ride-settlement:release-v1-company-ride-1',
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
      };
    })()`);
    await evaluate(`document.getElementById('company-trigger').click()`);
    const companyOpened = await waitUntilExpression(`(() => {
      const sim = window.sim;
      if (!sim.panels.active || sim.panels.active.id !== 'company') return null;
      const panel = sim.companyPanel.panel;
      if (!panel || !panel.isOpen) return null;
      const dialog = panel.dialog;
      const summary = document.getElementById('company-summary');
      const offers = [...dialog.querySelectorAll('[data-offer-id]')];
      const upgrades = [...dialog.querySelectorAll('[data-upgrade-id]')];
      const text = dialog.textContent;
      return {
        open: panel.isOpen,
        paused: sim.params.paused,
        role: dialog.getAttribute('role'),
        modal: dialog.getAttribute('aria-modal'),
        focusInside: dialog.contains(document.activeElement),
        summaryText: summary ? summary.textContent.slice(0, 300) : '',
        offerCount: offers.length,
        upgradeCount: upgrades.length,
        hasSda: /SDA/.test(text),
        forbidden: /(?:(?:^|[^a-z])-\\s*XP|XP\\s*loss|lost\\s+XP|will\\s+lose|\\bpenalt|pierdere|penaliz)/i.test(text),
        triggers: [...document.querySelectorAll('#panel-triggers button')].map((button) => button.textContent.trim()),
      };
    })()`, 6000);
    await pressKey('Escape', 'Escape', 27);
    await sleep(120);
    const companyClosed = await evaluate(`(() => ({
      active: window.sim.panels.active ? window.sim.panels.active.id : null,
      open: window.sim.companyPanel.panel.isOpen,
    }))()`);
    const companyFlow = { seed: companySeed, opened: companyOpened, closed: companyClosed };
    check(companySeed.fixedStatus === 'APPLIED' && companySeed.rideStatus === 'RECORDED'
      && companySeed.totals.profitMinorUnits < 0 && companySeed.totals.profitIsNegative === true
      && companySeed.totals.xpWrites === 0 && companySeed.totals.economyWrites === 0
      && companySeed.totals.historyScans === 0,
    `real company facts must record fixed/ride costs with negative profit and zero XP/economy writes (${JSON.stringify(companySeed)})`, failures);
    check(Boolean(companyOpened) && companyOpened.role === 'dialog' && companyOpened.modal === 'true'
      && companyOpened.focusInside === true && companyOpened.paused === true
      && companyOpened.offerCount >= 1 && companyOpened.upgradeCount >= 1 && companyOpened.hasSda === true
      && companyOpened.forbidden === false,
    `Company panel must show real ledger/evolution data (${JSON.stringify(companyOpened)})`, failures);
    check(companyClosed.active === null && companyClosed.open === false,
      `Escape must close Company panel (${JSON.stringify(companyClosed)})`, failures);

    // 7. Missions/daily/challenges flow with XP unchanged on refusals/failure.
    const xpBeforeMissions = await evaluate(`window.sim.missions.progress.readModel().balanceMicroXp`);
    await pressKey('F4', 'F4', 115);
    const missionsOpened = await waitUntilExpression(`(() => {
      const sim = window.sim;
      if (!sim.panels.active || sim.panels.active.id !== 'missions') return null;
      const panel = sim.missionsPanel.panel;
      if (!panel || !panel.isOpen) return null;
      const dialog = panel.dialog;
      const text = dialog.textContent;
      const campaign = dialog.querySelectorAll('#missions-campaign-stages > *').length;
      const tutorial = dialog.querySelectorAll('#missions-tutorial-steps > *').length;
      const daily = dialog.querySelectorAll('#missions-daily-rows > *').length;
      const campaignModel = sim.missions.campaign.readModel();
      const dailyModel = sim.missions.daily.readModel();
      return {
        open: panel.isOpen,
        paused: sim.params.paused,
        role: dialog.getAttribute('role'),
        modal: dialog.getAttribute('aria-modal'),
        focusInside: dialog.contains(document.activeElement),
        sections: dialog.querySelectorAll('[data-missions-section]').length,
        campaignDomRows: campaign,
        tutorialDomSteps: tutorial,
        dailyDomRows: daily,
        campaignStages: campaignModel && Array.isArray(campaignModel.stages) ? campaignModel.stages.length : null,
        dailyRows: dailyModel && Array.isArray(dailyModel.rows) ? dailyModel.rows.length : null,
        hasDailyClaim: Boolean(document.getElementById('missions-daily-claim')),
        hasTutorialStart: Boolean(document.getElementById('missions-tutorial-start')),
        hasChallengeRequest: Boolean(document.getElementById('missions-challenge-request-offer')),
        textLength: text.length,
        forbidden: /(?:(?:^|[^a-z])-\\s*XP|XP\\s*loss|lost\\s+XP|will\\s+lose|\\bpenalt|pierdere|penaliz)/i.test(text),
      };
    })()`, 6000);
    check(Boolean(missionsOpened) && missionsOpened.role === 'dialog' && missionsOpened.modal === 'true'
      && missionsOpened.focusInside === true && missionsOpened.paused === true
      && missionsOpened.campaignStages === 8 && missionsOpened.campaignDomRows >= 8
      && missionsOpened.dailyRows === 3 && missionsOpened.dailyDomRows === 3
      && missionsOpened.sections >= 5 && missionsOpened.hasTutorialStart === true
      && missionsOpened.hasDailyClaim === true && missionsOpened.hasChallengeRequest === true
      && missionsOpened.forbidden === false,
    `F4 missions dialog must show campaign/tutorial/daily/progress/challenge sections (${JSON.stringify(missionsOpened)})`, failures);

    const missionsActions = await evaluate(`(() => {
      const sim = window.sim;
      const panel = sim.missionsPanel.panel;
      const status = () => panel.status.textContent;
      const progress = sim.missions.progress;
      const director = sim.missions.director;
      const doc = document;
      const results = {};
      results.balanceStart = progress.readModel().balanceMicroXp;
      // Daily claim before any completion must refuse/credit nothing.
      doc.getElementById('missions-daily-claim').click();
      results.dailyClaimStatus = status();
      results.balanceAfterDailyClaim = progress.readModel().balanceMicroXp;
      // Early offer request exercises the real refusal path, then advance the
      // director (paused; live world-event progression is a documented limit).
      doc.getElementById('missions-challenge-request-offer').click();
      results.earlyOfferStatus = status();
      const hostTick = director.stats().hostTick;
      const advance = director.advance(hostTick + 1800);
      results.directorAdvance = advance.ok === true;
      doc.getElementById('missions-challenge-request-offer').click();
      results.offerStatus = status();
      const offered = director.panelView();
      results.offerId = offered.activeOffer ? offered.activeOffer.offerId : null;
      if (offered.activeOffer) {
        doc.getElementById('missions-challenge-accept').click();
        results.acceptStatus = status();
        const active = director.panelView().activeInstance;
        results.activeState = active ? active.state : null;
        results.balanceAfterAccept = progress.readModel().balanceMicroXp;
        if (active) {
          const failAdvance = director.advance(active.deadlineTick + 1);
          results.failAdvance = failAdvance.ok === true;
          const lastTick = panel.stats().lastOutcome && Number.isInteger(panel.stats().lastOutcome.tick)
            ? panel.stats().lastOutcome.tick : 0;
          panel.refresh(lastTick + 12);
          const failedView = director.panelView();
          results.lastResultState = failedView.lastResult ? failedView.lastResult.state : null;
          results.balanceAfterFail = progress.readModel().balanceMicroXp;
        }
      }
      // Real 5-step tutorial start from the same panel (no XP writes).
      doc.getElementById('missions-tutorial-start').click();
      results.tutorialStartStatus = status();
      results.tutorialStateAfterStart = sim.missions.tutorial.readModel().state;
      results.tutorialStepsAfterStart = doc.querySelectorAll('#missions-tutorial-steps > *').length;
      results.tutorialXpWrites = sim.missions.tutorial.readModel().xpWrites;
      results.balanceEnd = progress.readModel().balanceMicroXp;
      results.dialogTextForbidden = /(?:(?:^|[^a-z])-\\s*XP|XP\\s*loss|lost\\s+XP|will\\s+lose|\\bpenalt|pierdere|penaliz)/i.test(panel.dialog.textContent);
      results.entriesCount = progress.readModel().entries.length;
      return results;
    })()`);
    await pressKey('Escape', 'Escape', 27);
    await sleep(120);
    const missionsClosed = await evaluate(`(() => ({
      active: window.sim.panels.active ? window.sim.panels.active.id : null,
      open: window.sim.missionsPanel.panel.isOpen,
      xp: window.sim.missions.progress.readModel().balanceMicroXp,
    }))()`);
    const missionsFlow = { opened: missionsOpened, actions: missionsActions, closed: missionsClosed };
    check(missionsActions.balanceAfterDailyClaim === xpBeforeMissions
      && /NO_REWARDS|NOT_CLAIMABLE|REFUSED|NO_DAILY|REWARD/i.test(missionsActions.dailyClaimStatus),
    `daily claim before completion must not credit XP (${JSON.stringify({ status: missionsActions.dailyClaimStatus, before: xpBeforeMissions, after: missionsActions.balanceAfterDailyClaim })})`, failures);
    check(Boolean(missionsActions.offerId) && (missionsActions.activeState === 'ACCEPTED' || missionsActions.activeState === 'ACTIVE')
      && missionsActions.lastResultState === 'FAILED'
      && missionsActions.tutorialStateAfterStart === 'ACTIVE' && missionsActions.tutorialStepsAfterStart === 5
      && missionsActions.tutorialXpWrites === 0
      && missionsActions.balanceAfterAccept === xpBeforeMissions
      && missionsActions.balanceAfterFail === xpBeforeMissions
      && missionsActions.balanceEnd === xpBeforeMissions
      && missionsActions.dialogTextForbidden === false,
    `challenge offer/accept/fail and tutorial start must complete real lifecycle with zero XP loss (${JSON.stringify(missionsActions)})`, failures);
    check(missionsClosed.active === null && missionsClosed.open === false && missionsClosed.xp === xpBeforeMissions,
      `Escape must close missions dialog with XP unchanged (${JSON.stringify(missionsClosed)})`, failures);

    // 8. Save/load/export/import persistence flow over real IndexedDB.
    const persistence = await evaluate(`(async () => {
      const sim = window.sim;
      sim.pause(true);
      const tick = sim.data().tick;
      const progress = sim.missions.progress;
      const credit = progress.creditDaily({
        instanceId: 'release-v1-daily-1',
        kind: 'XP',
        status: 'GRANTED',
        amountMicroXp: 100000000,
        tick,
      });
      const remap = await sim.settings.remap('TAKE_MANUAL', 'F6');
      const dbDigest = async () => {
        const stores = ['meta', 'profiles', 'profileActivations', 'segments', 'scenarios', 'progress', 'settings', 'checkpoints'];
        const out = {};
        for (const store of stores) {
          try { out[store] = await sim.persistence.getAll(store); } catch { out[store] = []; }
        }
        return sim.savefile.savefileDigest(out);
      };
      const beforeExport = await dbDigest();
      const result = await sim.savefile.exportSavefile();
      const afterExport = await dbDigest();
      if (!result.ok) return { error: result };
      const preview = sim.savefile.preview(result.text);
      const read = sim.savefile.readSavefile(result.text);
      const bytes = new TextEncoder().encode(result.text).length;
      return {
        tick,
        credit: { ok: credit.ok === true && credit.credited === true, xpBalance: progress.readModel().balanceMicroXp },
        remap: { ok: remap.ok === true, binding: sim.settings.controlPreferences.bindings.TAKE_MANUAL },
        exportDbUnchanged: beforeExport === afterExport,
        export: {
          ok: result.ok === true,
          claimsBrowserWrite: result.claimsBrowserWrite,
          writes: result.writes,
          fileReadyForDownload: result.fileReadyForDownload === true,
          status: result.status,
          filename: result.filename,
          textBytes: bytes,
          sizes: result.sizes,
          summaryTick: result.summary ? result.summary.tick : null,
          summaryXp: result.summary && result.summary.xp ? result.summary.xp.totalBalanceMicroXp : null,
          summaryProfile: result.summary && result.summary.profile && result.summary.profile.ACADEMY
            ? result.summary.profile.ACADEMY.profileId : null,
        },
        preview: {
          ok: preview.ok === true,
          code: preview.code || null,
          previewId: preview.previewId || null,
          tick: preview.ok && preview.summary ? preview.summary.tick : null,
          xp: preview.ok && preview.summary ? preview.summary.xp.totalBalanceMicroXp : null,
          replacesProgress: preview.ok && preview.replaces ? preview.replaces.replacesCurrentProgress === true : null,
          xpPenalty: preview.ok && preview.replaces ? preview.replaces.xpPenalty : null,
        },
        read: { ok: read.ok === true, code: read.code || null, tick: read.ok && read.summary ? read.summary.tick : null },
        text: result.text,
        checkpointStatus: sim.checkpoints.status(),
        persistenceUi: {
          panelIds: Object.keys(sim.persistenceUi.panels || {}),
          savePanel: Boolean(sim.persistenceUi.savePanel),
          loadPanel: Boolean(sim.persistenceUi.loadPanel),
          profileExportPanel: Boolean(sim.persistenceUi.profileExportPanel),
          profileImportPanel: Boolean(sim.persistenceUi.profileImportPanel),
        },
      };
    })()`);
    if (persistence.error) throw new Error(`savefile export failed: ${JSON.stringify(persistence.error)}`);
    check(persistence.credit.ok === true && persistence.credit.xpBalance === 100000000
      && persistence.remap.ok === true && persistence.remap.binding === 'F6',
    `persistence seed must credit real XP and remap a setting (${JSON.stringify({ credit: persistence.credit, remap: persistence.remap })})`, failures);
    check(persistence.export.ok && persistence.export.claimsBrowserWrite === false
      && persistence.export.writes === 0 && persistence.export.fileReadyForDownload === true
      && persistence.exportDbUnchanged === true
      && persistence.export.textBytes === persistence.export.sizes.totalBytes
      && persistence.export.sizes.capBytes === 12285272
      && persistence.export.textBytes <= persistence.export.sizes.capBytes
      && persistence.export.summaryXp === 100000000
      && typeof persistence.export.filename === 'string' && persistence.export.filename.endsWith('.sdasave'),
    `real read-only .sdasave export must succeed under budget (${JSON.stringify(persistence.export)})`, failures);
    check(persistence.preview.ok === true && persistence.preview.tick === persistence.tick
      && persistence.preview.xp === 100000000 && persistence.preview.replacesProgress === true
      && persistence.preview.xpPenalty === false && persistence.read.ok === true,
    `savefile preview/read must validate exported state (${JSON.stringify({ preview: persistence.preview, read: persistence.read })})`, failures);
    check(persistence.checkpointStatus.storage.state === 'READY'
      && persistence.checkpointStatus.storage.role === 'WRITER'
      && persistence.checkpointStatus.intervalTicks === 1800,
    `checkpoint storage must be READY/WRITER with the 1800-tick autosave interval (${JSON.stringify(persistence.checkpointStatus.storage)})`, failures);
    check(persistence.persistenceUi.panelIds.length >= 4,
      `persistence UI panel services must be mounted (${JSON.stringify(persistence.persistenceUi)})`, failures);

    // Real tamper refusal, then confirmed import round-trip (with a non-XP mutation so
    // the replacement is visible without artificially lowering XP).
    const importResult = await evaluate(`(async () => {
      const sim = window.sim;
      const text = ${JSON.stringify(persistence.text)};
      const dbDigest = async () => {
        const stores = ['meta', 'profiles', 'profileActivations', 'segments', 'scenarios', 'progress', 'settings', 'checkpoints'];
        const out = {};
        for (const store of stores) {
          try { out[store] = await sim.persistence.getAll(store); } catch { out[store] = []; }
        }
        return sim.savefile.savefileDigest(out);
      };
      const tamperedObj = JSON.parse(text);
      tamperedObj.checksum.value = (tamperedObj.checksum.value[0] === '0' ? '1' : '0') + tamperedObj.checksum.value.slice(1);
      const beforeTamper = await dbDigest();
      const tamperedPreview = sim.savefile.preview(JSON.stringify(tamperedObj));
      const tamperedImport = await sim.savefile.importSavefile(JSON.stringify(tamperedObj), {
        previewId: '0'.repeat(64),
        confirmed: true,
      });
      const afterTamper = await dbDigest();
      // Mutate settings binding + hero pose without advancing the fixed tick.
      const mutateRemap = await sim.settings.remap('TAKE_MANUAL', 'F7');
      sim.resetAt({ x: 45, z: -90, yaw: 1.1 });
      const beforePreview = await dbDigest();
      const preview = sim.savefile.preview(text);
      const afterPreview = await dbDigest();
      const imported = await sim.savefile.importSavefile(text, {
        previewId: preview.previewId,
        confirmed: true,
      });
      const afterImport = await dbDigest();
      const stores = ['meta', 'profiles', 'profileActivations', 'segments', 'scenarios', 'progress', 'settings', 'checkpoints'];
      const rowCounts = {};
      const rowBytes = {};
      let totalDbBytes = 0;
      let checkpointRowBytes = null;
      for (const store of stores) {
        let rows = [];
        try { rows = await sim.persistence.getAll(store); } catch { rows = []; }
        rowCounts[store] = rows.length;
        const bytes = new TextEncoder().encode(JSON.stringify(rows)).length;
        rowBytes[store] = bytes;
        totalDbBytes += bytes;
        if (store === 'checkpoints' && rows.length > 0) {
          checkpointRowBytes = rows.map((row) => new TextEncoder().encode(JSON.stringify(row)).length).sort((a, b) => b - a)[0];
        }
      }
      let storageEstimate = null;
      try {
        if (navigator.storage && typeof navigator.storage.estimate === 'function') {
          storageEstimate = await navigator.storage.estimate();
        }
      } catch (error) {
        storageEstimate = { error: String(error && error.message ? error.message : error) };
      }
      const live = {
        paused: sim.params.paused,
        controls: { ...sim.controls },
        keyCount: sim.keys.size,
        modes: sim.modes.listVehicles().map((entry) => entry.mode),
        seat: sim.modes.seat,
        openSegments: sim.modes.openSegments().length,
        hero: { x: sim.state.x, z: sim.state.z, yaw: sim.state.yaw },
        xpBalance: sim.missions.progress.readModel().balanceMicroXp,
        dailyRewardCount: (sim.missions.daily.snapshot().rewardRegistry || []).length,
        settingsBinding: sim.settings.controlPreferences.bindings.TAKE_MANUAL,
        reloadScheduled: sim.savefile.status().reloadScheduled,
        checkpointCount: await sim.persistence.count('checkpoints'),
        progressRowCount: await sim.persistence.count('progress'),
        settingsRows: await sim.persistence.count('settings'),
      };
      const previewAgain = sim.savefile.preview(text);
      const importedAgain = await sim.savefile.importSavefile(text, {
        previewId: previewAgain.previewId,
        confirmed: true,
      });
      return {
        tampered: {
          previewOk: tamperedPreview.ok === true,
          previewCode: tamperedPreview.code || null,
          importOk: tamperedImport.ok === true,
          importCode: tamperedImport.code || null,
          dbUnchanged: beforeTamper === afterTamper,
        },
        mutation: { remapOk: mutateRemap.ok === true, binding: 'F7' },
        preview: {
          ok: preview.ok === true,
          code: preview.code || null,
          writes: preview.writes,
          dbUnchanged: beforePreview === afterPreview,
        },
        imported: {
          ok: imported.ok === true,
          code: imported.code || null,
          reason: imported.reason || null,
          committed: imported.committed === true,
          durable: imported.durable === true,
          published: imported.published === true,
          xpBalanceMicroXp: imported.xpBalanceMicroXp,
          rewardsReapplied: imported.rewardsReapplied,
          offlineTicksCredited: imported.offlineTicksCredited,
          offlineIncomeMinorUnits: imported.offlineIncomeMinorUnits,
          launch: imported.launch || null,
        },
        afterImportChanged: beforePreview !== afterImport,
        live,
        storage: {
          rowCounts,
          rowBytes,
          totalJsonBytes: totalDbBytes,
          checkpointRowBytes,
          estimate: storageEstimate,
        },
        importedAgain: {
          ok: importedAgain.ok === true,
          code: importedAgain.code || null,
          xpDelta: importedAgain.xpDelta,
          xpBalanceMicroXp: importedAgain.xpBalanceMicroXp,
          dailyRewardCountUnchanged: importedAgain.dailyRewardCountUnchanged,
          rewardsReapplied: importedAgain.rewardsReapplied,
          offlineTicksCredited: importedAgain.offlineTicksCredited,
        },
      };
    })()`);
    check(importResult.tampered.previewOk === false && importResult.tampered.previewCode === 'CHECKSUM_MISMATCH'
      && importResult.tampered.importOk === false && importResult.tampered.dbUnchanged === true,
    `tampered savefile must be refused without writes (${JSON.stringify(importResult.tampered)})`, failures);
    check(importResult.preview.ok === true && importResult.preview.writes === 0
      && importResult.preview.dbUnchanged === true,
    `savefile preview must write nothing (${JSON.stringify(importResult.preview)})`, failures);
    check(importResult.imported.ok === true && importResult.imported.committed === true
      && importResult.imported.durable === true && importResult.imported.published === true
      && importResult.imported.xpBalanceMicroXp === 100000000
      && importResult.imported.rewardsReapplied === 0
      && importResult.imported.offlineTicksCredited === 0
      && importResult.imported.offlineIncomeMinorUnits === 0
      && importResult.afterImportChanged === true,
    `confirmed savefile import must commit atomically with zero reward/offline credit (${JSON.stringify(importResult.imported)})`, failures);
    check(importResult.live.paused === true && importResult.live.seat === null
      && importResult.live.openSegments === 0
      && importResult.live.modes.every((mode) => mode === 'AUTO')
      && importResult.live.xpBalance === 100000000
      && importResult.live.settingsBinding === 'F6'
      && Math.abs(importResult.live.hero.x - 45) > 1
      && importResult.live.reloadScheduled === false
      && importResult.live.checkpointCount >= 1 && importResult.live.progressRowCount >= 1
      && importResult.live.settingsRows >= 1,
    `import must replace live state, restore exported settings, launch PAUSED/AUTO and hot-apply without reload (${JSON.stringify(importResult.live)})`, failures);
    check(importResult.importedAgain.ok === true && importResult.importedAgain.xpDelta === 0
      && importResult.importedAgain.rewardsReapplied === 0
      && importResult.importedAgain.offlineTicksCredited === 0,
    `second identical import must be idempotent (${JSON.stringify(importResult.importedAgain)})`, failures);
    check(importResult.storage.totalJsonBytes > 0 && importResult.storage.checkpointRowBytes > 0
      && importResult.storage.checkpointRowBytes <= 1048576
      && persistence.export.textBytes <= 12285272,
    `durable storage must be measurable and within published budgets (${JSON.stringify(importResult.storage)})`, failures);

    // Pause menu rows + native Save dialog presence (closed after Escape).
    const pauseRows = await evaluate(`(() => {
      const sim = window.sim;
      sim.pause(true);
      sim.hud.panel();
      const rows = [...document.querySelectorAll('#options button')].map((button) => ({
        text: button.textContent.trim(),
        type: button.getAttribute('type'),
      }));
      const wanted = ['SAVE GAME TO FILE', 'LOAD GAME FROM FILE', 'EXPORT PROFILE', 'IMPORT PROFILE'];
      const present = wanted.map((name) => {
        const matches = rows.filter((row) => row.text.startsWith(name));
        return { name, count: matches.length, type: matches[0] ? matches[0].type : null };
      });
      const saveButton = [...document.querySelectorAll('#options button')]
        .find((button) => button.textContent.trim().startsWith('SAVE GAME TO FILE'));
      if (saveButton) { saveButton.focus(); saveButton.click(); }
      return { present, clicked: Boolean(saveButton), pauseVisible: !document.getElementById('pause').hidden };
    })()`);
    const savePanelOpened = await waitUntilExpression(`(() => {
      const sim = window.sim;
      const wrapper = sim.persistenceUi && sim.persistenceUi.savePanel;
      const panel = sim.persistenceUi && sim.persistenceUi.panels && sim.persistenceUi.panels.saveGame
        ? sim.persistenceUi.panels.saveGame.panel : null;
      if (!panel || !panel.isOpen) return null;
      return {
        panelId: panel.id,
        open: panel.isOpen,
        role: panel.dialog.getAttribute('role'),
        focusInside: panel.dialog.contains(document.activeElement),
        paused: sim.params.paused,
      };
    })()`, 5000);
    await pressKey('Escape', 'Escape', 27);
    await sleep(120);
    const savePanelClosed = await evaluate(`(() => {
      const sim = window.sim;
      const panel = sim.persistenceUi.panels.saveGame.panel;
      return {
        open: panel.isOpen,
        active: sim.panels.active ? sim.panels.active.id : null,
        paused: sim.params.paused,
      };
    })()`);
    const pauseFlow = {
      rows: pauseRows,
      saveDialog: savePanelOpened,
      closed: savePanelClosed,
    };
    check(pauseRows.present.every((row) => row.count === 1 && row.type === 'button'),
      `pause menu must expose each native persistence row once as type=button (${JSON.stringify(pauseRows.present)})`, failures);
    check(Boolean(savePanelOpened) && savePanelOpened.role === 'dialog' && savePanelOpened.focusInside === true
      && savePanelOpened.paused === true && savePanelClosed.open === false && savePanelClosed.active === null,
    `native Save row must open an accessible Save dialog that Escape closes (${JSON.stringify(pauseFlow)})`, failures);

    // 9. Chaos/decor/destruction flow + zero progression/ledger writes.
    const destructionFlow = await evaluate(`(() => {
      const sim = window.sim;
      const d = sim.destructible;
      const feedback = sim.destructionFeedback;
      const controller = feedback.controller;
      const canonical = (value) => JSON.stringify(value);
      const step = (count = 1) => {
        for (let index = 0; index < count; index += 1) {
          sim.params.paused = false;
          sim.advance(1 / 120);
          sim.params.paused = true;
        }
      };
      sim.pause(true);
      sim.params.paused = true;
      const progressBefore = canonical(sim.missions.progress.snapshot());
      const ledgerBefore = canonical(sim.economy.ledger.snapshot());
      const objectsBefore = d.stats().objects;
      const feedbackBefore = controller.reactions().length;
      const target = d.objects().find((object) => !object.chainPack && object.state === 'INTACT');
      step(1);
      const tick = sim.data().tick;
      const response = d.applyImpact({
        objectId: target.objectId,
        impulseNs: target.breakImpulseNs * 2,
        tick,
        mode: 'MANUAL',
        instigator: { type: 'VEHICLE', id: 'vehicle:hero:0', driverKind: 'PLAYER' },
        vehicleMassKg: 1400,
        direction: { x: 1, z: 0 },
        incidentId: 'release-v1-break',
      });
      feedback.updateWorld();
      feedback.updateHud(tick);
      const hud = document.getElementById('destruction-feedback-hud');
      const hudSnapshot = {
        hidden: hud.hidden,
        role: hud.getAttribute('role'),
        text: hud.textContent,
        audioState: hud.getAttribute('data-audio-state'),
        visual: hud.getAttribute('data-visual'),
        forbidden: /(?:(?:^|[^a-z])-\\s*XP|XP\\s*loss|lost\\s+XP|will\\s+lose|\\bpenalt|pierdere|penaliz)/i.test(hud.textContent),
      };
      const reactions = controller.reactions();
      const latest = reactions[reactions.length - 1] || null;
      const busEvents = sim.events.recentEvents(500)
        .filter((event) => event.type === 'DESTRUCTIBLE_BROKEN' && event.payload.objectId === target.objectId);
      const feedbackAfter = feedback.stats();
      const sealed = typeof d.sealReplayChunk === 'function' ? d.sealReplayChunk() : null;
      const sealedChunk = sealed && sealed.ok === true ? sealed.chunk : null;
      const sealedProjection = sealedChunk ? sim.destructionReplay.projectSealedChunk(sealedChunk) : null;
      const sealedTypes = sealedChunk && Array.isArray(sealedChunk.events)
        ? [...new Set(sealedChunk.events.map((event) => event.type))] : [];
      const sealedChecksum = sealedChunk ? sealedChunk.checksum : null;
      const progressAfterBreak = canonical(sim.missions.progress.snapshot());
      const ledgerAfterBreak = canonical(sim.economy.ledger.snapshot());
      const resetTick = sim.data().tick;
      const reset = d.worldReset({ tick: resetTick, reason: 'SCENARIO_RESET', resetId: 'release-v1-reset' });
      step(1);
      const objectsAfterReset = d.stats().objects;
      const feedbackAfterReset = feedback.stats();
      const hudAfterReset = document.getElementById('destruction-feedback-hud');
      const hudAfterResetHidden = hudAfterReset.hidden;
      const progressAfterReset = canonical(sim.missions.progress.snapshot());
      const ledgerAfterReset = canonical(sim.economy.ledger.snapshot());
      return {
        target: { objectId: target.objectId, archetype: target.archetype, chainPack: target.chainPack },
        response: {
          ok: response.ok === true,
          status: response.status,
          events: response.events.length,
          eventType: response.events[0] ? response.events[0].type : null,
        },
        busEvents: busEvents.length,
        feedback: {
          reactionsBefore: feedbackBefore,
          reactionsAfter: reactions.length,
          latestType: latest ? latest.type : null,
          latestReaction: latest ? latest.reaction : null,
          latestVisual: latest && latest.visual ? latest.visual.kind : null,
          fragmentsActive: feedbackAfter.feedback.fragments.active,
          shockRingsActive: feedbackAfter.feedback.shockRings.active,
          duplicateEvents: feedbackAfter.feedback.feedback.duplicateEvents,
          worldPool: feedbackAfter.world.pool,
          worldAllocations: feedbackAfter.world.allocations + feedbackAfter.world.perFrameAllocations,
        },
        hud: hudSnapshot,
        replay: {
          ok: Boolean(sealed && sealed.ok === true && sealedChunk && sealedProjection && sealedProjection.ok === true),
          reactions: sealedProjection && Array.isArray(sealedProjection.reactions) ? sealedProjection.reactions.length : 0,
          sealedTypes,
          checksum: sealedChecksum,
          artifactsZero: sealedProjection && sealedProjection.artifacts
            ? ['simulationSteps', 'physicsSteps', 'policySteps', 'awardSteps', 'learningSteps', 'xpWrites',
              'scoreWrites', 'ledgerWrites', 'profileWrites', 'liveMutations', 'busEmissions', 'audioPlayed',
              'rendererCalls'].every((key) => sealedProjection.artifacts[key] === 0)
            : false,
        },
        progression: {
          progressUnchangedOnBreak: progressBefore === progressAfterBreak,
          ledgerUnchangedOnBreak: ledgerBefore === ledgerAfterBreak,
          progressUnchangedOnReset: progressBefore === progressAfterReset,
          ledgerUnchangedOnReset: ledgerBefore === ledgerAfterReset,
        },
        reset: {
          ok: reset.ok === true,
          status: reset.status,
          generation: reset.generation,
          objectsReopened: reset.objectsReopened,
          objectsIntact: objectsAfterReset.intact,
          objectsBroken: objectsAfterReset.broken,
          feedbackFragmentsAfterReset: feedbackAfterReset.feedback.fragments.active,
          hudHiddenAfterReset: hudAfterResetHidden,
        },
        objectsBefore,
        modes: sim.modes.listVehicles().map((entry) => entry.mode),
        decorResetHandle: Boolean(sim.decorReset && typeof sim.decorReset.worldReset === 'function'),
      };
    })()`);
    check(destructionFlow.response.ok === true && destructionFlow.response.status === 'BROKEN'
      && destructionFlow.response.events === 1 && destructionFlow.response.eventType === 'DESTRUCTIBLE_BROKEN'
      && destructionFlow.busEvents === 1,
    `real destructible impact must break exactly one object and publish one real event (${JSON.stringify({ target: destructionFlow.target, response: destructionFlow.response, busEvents: destructionFlow.busEvents })})`, failures);
    check(destructionFlow.feedback.latestType === 'DESTRUCTIBLE_BROKEN'
      && destructionFlow.feedback.reactionsAfter === destructionFlow.feedback.reactionsBefore + 1
      && destructionFlow.feedback.fragmentsActive === 3 && destructionFlow.feedback.shockRingsActive === 1
      && destructionFlow.feedback.latestVisual === 'SHOCK_RING'
      && destructionFlow.feedback.worldAllocations === 0,
    `destruction feedback must react once with 3 fragments + 1 shock ring and no allocations (${JSON.stringify(destructionFlow.feedback)})`, failures);
    check(destructionFlow.hud.hidden === false && destructionFlow.hud.role === 'status'
      && /visual effect/i.test(destructionFlow.hud.text) && destructionFlow.hud.forbidden === false,
    `destruction HUD must show accessible visual-effect text without forbidden copy (${JSON.stringify(destructionFlow.hud)})`, failures);
    check(destructionFlow.replay.ok === true && destructionFlow.replay.artifactsZero === true
      && destructionFlow.replay.sealedTypes.includes('DESTRUCTIBLE_BROKEN'),
    `sealed replay projection must read the live destructible chunk with zero artifacts (${JSON.stringify(destructionFlow.replay)})`, failures);
    check(destructionFlow.progression.progressUnchangedOnBreak && destructionFlow.progression.ledgerUnchangedOnBreak
      && destructionFlow.progression.progressUnchangedOnReset && destructionFlow.progression.ledgerUnchangedOnReset,
    `destruction/reset must write zero progression or ledger state (${JSON.stringify(destructionFlow.progression)})`, failures);
    check(destructionFlow.reset.ok === true && destructionFlow.reset.objectsReopened >= 1
      && destructionFlow.reset.objectsIntact === 35 && destructionFlow.reset.objectsBroken === 0
      && destructionFlow.reset.feedbackFragmentsAfterReset === 0
      && destructionFlow.reset.hudHiddenAfterReset === true && destructionFlow.decorResetHandle === true,
    `decor world reset must reopen broken objects back to 35 intact and clear feedback/hud (${JSON.stringify(destructionFlow.reset)})`, failures);

    // 10. Resume, final frames, memory/performance metrics and error checks.
    const memoryAfterFlows = await evaluate(`(() => {
      const memory = performance.memory ? {
        usedJSHeapSize: performance.memory.usedJSHeapSize,
        totalJSHeapSize: performance.memory.totalJSHeapSize,
        jsHeapSizeLimit: performance.memory.jsHeapSizeLimit,
      } : null;
      return { memory };
    })()`);
    const metricsAfterFlows = await metricsSnapshot();
    const finalBefore = await evaluate(`(() => {
      window.sim.pause(false);
      return { frames: window.sim.data().frames, tick: window.sim.data().tick };
    })()`);
    await sleep(700);
    const finalAfter = await evaluate(`(() => ({
      frames: window.sim.data().frames,
      tick: window.sim.data().tick,
      paused: window.sim.params.paused,
      activePanel: window.sim.panels.active ? window.sim.panels.active.id : null,
    }))()`);
    check(finalAfter.frames > finalBefore.frames && finalAfter.tick >= finalBefore.tick
      && finalAfter.paused === false && finalAfter.activePanel === null,
    `game must keep advancing frames after all flows (${JSON.stringify({ finalBefore, finalAfter })})`, failures);
    check(errors.length === 0, `console errors: ${errors.slice(0, 8).join(' | ')}`, failures);

    report = {
      capturedAt: new Date().toISOString(),
      board,
      manifest,
      environment,
      boot: {
        wallMs: bootWallMs,
        pollIntervalMs: 100,
        pageNowMs: Math.round(environment.pageNowMs * 100) / 100,
        framesAtReady: ready.frames,
        tickAtReady: ready.tick,
        navigation: environment.navigation,
        paints: environment.paints,
      },
      api,
      freeDrive,
      raceFlow,
      learningFlow,
      fleetFlow,
      economyFlow,
      companyFlow,
      missionsFlow,
      persistence,
      importResult,
      pauseFlow,
      destructionFlow,
      finalState: {
        before: finalBefore,
        after: finalAfter,
        performanceMetrics: metricsAfterFlows,
        pageMemory: memoryAfterFlows.memory,
      },
      console: { errors, warnings: warnings.slice(0, 20), warningCount: warnings.length },
      budgets: {
        environmentLabel: 'headless Chrome (--headless=new, --enable-unsafe-swiftshader, --window-size=1280,720); actual WebGL renderer reported by page in glRenderer',
        renderer: {
          opticsMode: environment.renderer.opticsMode,
          isWebGL2: environment.renderer.isWebGL2,
          glRenderer: environment.renderer.glRenderer,
          glVendor: environment.renderer.glVendor,
          viewport: environment.viewport,
          freeDriveAvgFps: freeDrive.frames.avgFps,
          freeDriveFrameMsP95: freeDrive.frames.frameMsP95,
          freeDriveFrameMsP99: freeDrive.frames.frameMsP99,
          simDisplayFps: freeDrive.displayFps,
          simDisplayP99Ms: freeDrive.displayP99Ms,
          drawCalls: freeDrive.dataEnd.draw,
          triangles: freeDrive.dataEnd.tris,
        },
        boot: {
          wallMs: bootWallMs,
          pageNowMs: Math.round(environment.pageNowMs * 100) / 100,
          domContentLoadedMs: environment.navigation ? environment.navigation.domContentLoadedEventEndMs : null,
          loadEventEndMs: environment.navigation ? environment.navigation.loadEventEndMs : null,
          note: 'wallMs includes readiness polling (~100 ms quantization)',
        },
        memory: {
          performanceMemoryAfterBoot: environment.memory,
          performanceMemoryAfterFlows: memoryAfterFlows.memory,
          cdpMetrics: metricsAfterFlows,
        },
        storage: {
          savefileExportBytes: persistence.export.textBytes,
          savefileCapBytes: persistence.export.sizes.capBytes,
          savefileSizes: persistence.export.sizes,
          checkpointBudgetRecordBytes: 1048576,
          checkpointRowBytesObserved: importResult.storage.checkpointRowBytes,
          indexedDbRowCounts: importResult.storage.rowCounts,
          indexedDbRowBytes: importResult.storage.rowBytes,
          indexedDbTotalJsonBytes: importResult.storage.totalJsonBytes,
          storageEstimate: importResult.storage.estimate,
        },
        assets: {
          packs: manifest.packs,
          meshes: manifest.meshes,
          vertices: manifest.vertices,
          triangles: manifest.triangles,
          bytes: manifest.bytes,
          matchesPublished: manifest.matchesPublished,
        },
      },
      failures,
      warnings,
    };

    await mkdir(ARTIFACTS, { recursive: true });
    await writeFile(join(ARTIFACTS, 'release-v1.json'), JSON.stringify(report, null, 2));

    console.log(`Board/evidence: V1 ${board.v1Done}/67 Done, evidence ${board.validatedV1Evidence}/67 valid, ` +
      `all Done ${board.allDoneTaskFiles}/${board.allEvidenceFiles} evidenced, gaps ${board.gapCount}`);
    console.log(`Manifest: ${manifest.packs} packs, ${manifest.meshes} meshes, ${manifest.bytes} bytes ` +
      `(published match: ${manifest.matchesPublished})`);
    console.log(`Boot: wall ${bootWallMs} ms (poll 100 ms), pageNow ${Math.round(environment.pageNowMs)} ms, ` +
      `nav DCL ${environment.navigation?.domContentLoadedEventEndMs} ms, load ${environment.navigation?.loadEventEndMs} ms`);
    console.log(`Renderer: ${environment.renderer.opticsMode} / ${environment.renderer.glRenderer}; ` +
      `viewport ${environment.viewport.innerWidth}x${environment.viewport.innerHeight} DPR ${environment.viewport.devicePixelRatio}; ` +
      `RT ${environment.viewport.renderTargetWidth}x${environment.viewport.renderTargetHeight}`);
    console.log(`Free drive: ${freeDrive.wallFramesDelta} frames, ${freeDrive.tickDelta} ticks, ` +
      `${freeDrive.frames.avgFps} avg fps, ${freeDrive.frames.frameMsP95} ms p95, speed ${freeDrive.speedMps} m/s, ` +
      `moved ${freeDrive.movedM} m, draw ${freeDrive.dataEnd.draw}, tris ${freeDrive.dataEnd.tris}`);
    console.log(`Storage: savefile ${persistence.export.textBytes} B / cap ${persistence.export.sizes.capBytes} B; ` +
      `checkpoint row ${importResult.storage.checkpointRowBytes} B; IndexedDB JSON ${importResult.storage.totalJsonBytes} B ` +
      `(rows ${JSON.stringify(importResult.storage.rowCounts)}); estimate ${JSON.stringify(importResult.storage.estimate)}`);
    console.log(`Flows: race=${raceFlow.drive.race} learning=${Boolean(learningDialog)} fleet=${fleetFlow.opened?.rowCount} ` +
      `economy=${economyFlow.settlementStatus}/${economyFlow.hudMatched} company=${companyFlow.opened?.offerCount} ` +
      `missions=${missionsFlow.actions.lastResultState} saveImport=${importResult.imported.ok} ` +
      `destruction=${destructionFlow.response.status}/${destructionFlow.reset.objectsIntact}`);
    if (warnings.length) console.log(`warnings: ${warnings.length} (first: ${warnings[0].slice(0, 180)})`);
    if (failures.length > 0) {
      for (const failure of failures) console.error(`✗ ${failure}`);
      console.error(`✗ release V1 probe failed (${failures.length} check${failures.length === 1 ? '' : 's'})`);
      await cleanup(1);
      process.exit(1);
    }
    console.log(`✓ release V1 probe passed: board/evidence, cross-domain browser flows, budgets and zero console errors`);
    console.log(`✓ report: ${join('artifacts', 'release-v1.json')}`);
    await cleanup(0);
    process.exit(0);
  } catch (error) {
    console.error(error);
    await cleanup(exitCode === 0 ? 1 : exitCode);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
