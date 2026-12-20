#!/usr/bin/env node
/**
 * PBI 359 — final V2 release verification probe (extended catalog, contexts and
 * challenges, plus V1 release compatibility and real budgets).
 *
 * Runs without dependencies or a bundler:
 *   1. audits the board/evidence: V1 288–354 remain Done with valid evidence,
 *      V2 355–357 and release dependency 358 are physically Done with valid
 *      evidence, every Done task has valid evidence, and evidence files for
 *      tasks still in `In Progress` are explicitly allowed and reported (so
 *      the orchestrator can run the probe through `finish` before/after the
 *      physical move of PBI 359 without false gaps);
 *   2. audits public/assets/packs/manifest.json against the published V1 asset
 *      footprint (10 packs, 192 meshes, 524,227 vertices, 13,861,885 bytes);
 *   3. boots the real `/?test` build in an isolated headless Chrome profile
 *      (fresh temporary user-data-dir/DB, unique local ports) and verifies:
 *      - V2 355: full 80-key catalog (24 M + 56 R reserved), real V1 export
 *        document + real module-built V1 chain migration (DEFAULT/
 *        CATALOG_DEFAULT and RESERVED_UNSET), exact rollback, closed
 *        MIGRATION_NOT_REPRESENTABLE edit refusal, atomic failed migration
 *        zero-write/source-untouched/retryable over a real repository port,
 *        closed unknown-key/unit/estimation refusals;
 *      - V2 356: authoritative pedestrian/hazard/crosswalk/routing/extended
 *        signal-yield-STOP/service-stop facts at 120 Hz ticks independent of
 *        camera, shared policy over TAXI/CIVILIAN/PLAYER/GENERIC, V1 profile
 *        signal/stop/yield byte-identical baseline, 32 covered R keys vs 24
 *        unconsumed, closed refusals and fail-closed safety caps/floors,
 *        deterministic repeated ticks and a fresh independent module run;
 *      - V2 357: composed 27-template catalog (12 V1 + 15 V2) with zero
 *        collisions preserving V1 IDs/reward/record keys, 15 validated V2
 *        templates with pure evaluators over real units/ranges, wrong-unit/
 *        unknown-key/caller-score/yield/walking-V3 refusals, explicit 15
 *        covered / 41 not-yet-covered R-key coverage report, real V2 offer/
 *        accept/complete/reward/record flow through the live director and F4
 *        panel with no duplicates and zero XP loss, V1 panel/challenges
 *        untouched;
 *      - V1 compatibility: V1 XP/progress/unlocks/vehicles byte-identical
 *        across V2 catalog/context/catalog-verification operations, V1 flows
 *        (free drive, race, fleet 64 actors/24 taxis, economy/company,
 *        missions, savefile/checkpoint, destruction) still working alongside
 *        V2, all 64 fleet actors selectable and blockedTaxis = 0;
 *      - ?test API handles (V1 compatibility + V2 diagnostic), sim.data()
 *        fields, zero console/shader errors, live frames after flows;
 *   4. measures real observed V2 query/panel/evaluation timings, boot/frames,
 *      memory and storage budgets, bounded handles/caps and writes
 *      artifacts/release-v2.json (git-ignored) for reproducibility.
 *
 *   node tools/probe-release-v2.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-release-v2.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir, cpus, totalmem } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_RELEASE_V2_PORT || 5252);
const DEBUG_PORT = Number(process.env.PROBE_RELEASE_V2_DEBUG_PORT || 9392);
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

function validateEvidenceShape(evidence, id) {
  return evidence && evidence.id === id
    && evidence.criteriaSatisfied === true
    && typeof evidence.result === 'string' && evidence.result.trim().length > 0
    && typeof evidence.limitations === 'string'
    && Array.isArray(evidence.checks) && evidence.checks.length > 0
    && evidence.checks.every((argv) => Array.isArray(argv) && argv.length > 0
      && argv.every((part) => typeof part === 'string' && part.length > 0));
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
  const v2FoundationIds = ['355', '356', '357'];
  const releaseDependencyId = '358';
  const releaseTaskId = '359';
  const evidenceDir = join(root, 'PBI', 'evidence');
  let evidenceFiles = [];
  try {
    evidenceFiles = (await readdir(evidenceDir))
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.replace(/\.json$/, ''))
      .sort();
  } catch {}
  const evidenceSet = new Set(evidenceFiles);

  const gaps = {
    missingV1Done: [],
    v1InTodo: [],
    v1InProgress: [],
    missingV2FoundationDone: [],
    v2FoundationInTodo: [],
    v2FoundationInProgress: [],
    missingReleaseDependencyDone: [],
    wrongStatus: [],
    missingCompletedAt: [],
    missingEvidence: [],
    invalidEvidence: [],
    doneWithoutEvidence: [],
    evidenceWithoutDone: [],
  };
  const evidenceByDoneId = new Map();
  let validatedV1Evidence = 0;
  let validatedV2FoundationEvidence = 0;
  let allDoneValidEvidence = 0;
  let releaseDependencyDone = false;
  let releaseDependencyEvidenceValid = false;

  for (const id of v1Ids) {
    if (!doneById.has(id)) gaps.missingV1Done.push(id);
  }
  for (const id of v2FoundationIds) {
    if (!doneById.has(id)) gaps.missingV2FoundationDone.push(id);
  }
  if (!doneById.has(releaseDependencyId)) gaps.missingReleaseDependencyDone.push(releaseDependencyId);
  for (const id of todoIds) {
    if (Number(id) >= 288 && Number(id) <= 354) gaps.v1InTodo.push(id);
    if (v2FoundationIds.includes(id)) gaps.v2FoundationInTodo.push(id);
  }
  for (const id of progressIds) {
    if (Number(id) >= 288 && Number(id) <= 354) gaps.v1InProgress.push(id);
    if (v2FoundationIds.includes(id)) gaps.v2FoundationInProgress.push(id);
  }

  for (const [id, file] of doneById) {
    const text = await readFile(join(root, 'PBI', 'Done', file), 'utf8');
    const frontmatter = text.split('---')[1] || '';
    if (!/status:\s*"?Done"?/.test(frontmatter)) gaps.wrongStatus.push(id);
    if (!/completed_at:\s*"\d{4}-\d{2}-\d{2}T/.test(frontmatter)) gaps.missingCompletedAt.push(id);
    const evidencePath = join(evidenceDir, `${id}.json`);
    if (!existsSync(evidencePath)) {
      gaps.missingEvidence.push(id);
      gaps.doneWithoutEvidence.push(id);
      continue;
    }
    try {
      const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
      const valid = validateEvidenceShape(evidence, id);
      evidenceByDoneId.set(id, { valid });
      if (valid) {
        allDoneValidEvidence += 1;
        if (Number(id) >= 288 && Number(id) <= 354) validatedV1Evidence += 1;
        if (v2FoundationIds.includes(id)) validatedV2FoundationEvidence += 1;
        if (id === releaseDependencyId) {
          releaseDependencyDone = true;
          releaseDependencyEvidenceValid = true;
        }
      } else {
        gaps.invalidEvidence.push(id);
      }
    } catch {
      gaps.invalidEvidence.push(id);
      evidenceByDoneId.set(id, { valid: false });
    }
  }

  // Evidence files for tasks still physically in `In Progress` are explicitly
  // allowed (finish writes evidence before the physical Done move), validated
  // and reported separately; they are never counted as gaps.
  const evidenceForInProgress = [];
  for (const id of evidenceFiles) {
    if (doneById.has(id)) continue;
    if (progressIds.has(id)) {
      let valid = false;
      try {
        const evidence = JSON.parse(await readFile(join(evidenceDir, `${id}.json`), 'utf8'));
        valid = validateEvidenceShape(evidence, id);
      } catch {}
      evidenceForInProgress.push({ id, valid });
      continue;
    }
    gaps.evidenceWithoutDone.push(id);
  }
  const releaseTaskState = doneById.has(releaseTaskId) ? 'Done'
    : progressIds.has(releaseTaskId) ? 'In Progress'
      : todoIds.has(releaseTaskId) ? 'To Do' : 'Absent';
  const releaseTaskEvidence = evidenceByDoneId.get(releaseTaskId)
    || evidenceForInProgress.find((entry) => entry.id === releaseTaskId)
    || null;

  const gapCount = Object.values(gaps).reduce((sum, list) => sum + list.length, 0);
  const totalDone = doneFiles.length;
  const v1Done = v1Ids.filter((id) => doneById.has(id)).length;
  const v2FoundationDone = v2FoundationIds.filter((id) => doneById.has(id)).length;
  return {
    scope: 'V1 PBI 288–354 (67) + V2 foundation 355–357 (3) + V1 release dependency 358 + current V2 release task 359',
    v1Total: v1Ids.length,
    v1Done,
    validatedV1Evidence,
    v2FoundationIds,
    v2FoundationDone,
    validatedV2FoundationEvidence,
    releaseDependencyId,
    releaseDependencyDone,
    releaseDependencyEvidenceValid,
    releaseTask: {
      id: releaseTaskId,
      state: releaseTaskState,
      evidence: releaseTaskEvidence,
    },
    allDoneTaskFiles: totalDone,
    allDoneWithValidEvidence: allDoneValidEvidence,
    allDoneTasksEvidenced: totalDone > 0 && allDoneValidEvidence === totalDone && gaps.doneWithoutEvidence.length === 0,
    allEvidenceFiles: evidenceFiles.length,
    evidenceForInProgress,
    evidenceForInProgressCount: evidenceForInProgress.length,
    doneIds: [...doneById.keys()].sort(),
    evidenceIds: evidenceFiles,
    otherDone: [...doneById.keys()].filter((id) => Number(id) > 354).sort(),
    otherEvidence: evidenceFiles.filter((id) => Number(id) > 354),
    todoIds: [...todoIds].sort(),
    progressIds: [...progressIds].sort(),
    gaps,
    gapCount,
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
  check(board.v1Done === 67 && board.validatedV1Evidence === 67
    && board.gaps.v1InTodo.length === 0 && board.gaps.v1InProgress.length === 0,
  `V1 288–354 must remain 67/67 Done with 67 valid evidence files (got ${board.v1Done}/${board.validatedV1Evidence})`, failures);
  check(board.v2FoundationDone === 3 && board.validatedV2FoundationEvidence === 3
    && board.gaps.v2FoundationInTodo.length === 0 && board.gaps.v2FoundationInProgress.length === 0,
  `V2 355–357 must be 3/3 Done with 3 valid evidence files (got ${board.v2FoundationDone}/${board.validatedV2FoundationEvidence})`, failures);
  check(board.releaseDependencyDone === true && board.releaseDependencyEvidenceValid === true,
    'release dependency PBI 358 must be physically Done with valid evidence', failures);
  check(board.allDoneTasksEvidenced === true,
    `every Done task must have valid evidence (${board.allDoneWithValidEvidence}/${board.allDoneTaskFiles}, gaps ${JSON.stringify(board.gaps)})`, failures);

  const manifest = await auditManifest();
  check(manifest.matchesPublished,
    `asset manifest must match published V1 footprint ${JSON.stringify(manifest.expected)} (got ${JSON.stringify(manifest)})`, failures);

  const chrome = await findChrome();
  if (!chrome) throw new Error('No Chrome/Chromium found. Set CHROME_PATH.');

  const server = spawn(process.execPath, [join(root, 'tools', 'serve.mjs')], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  server.stderr.on('data', (chunk) => process.stderr.write(chunk));
  await waitFor(`${BASE}/`);

  const profile = await mkdtemp(join(tmpdir(), 'eden-release-v2-probe-'));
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
        if (!window.sim.v2Contexts || !window.sim.v2Challenges || !window.sim.missions || !window.sim.persistence) return null;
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
      throw new Error('Game did not reach a ready first frame with V2 handles');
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

    // 1. ?test API handles: V1 compatibility surface + V2 diagnostic handles.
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
        'profileTransfer', 'v2Contexts', 'v2Challenges', 'decorCheckpointAdapter', 'decorReset',
        'destructionFeedback', 'destructionReplay', 'destructionHud', 'data', 'studioControls',
        'layers', 'train', 'wyrm', 'population', 'tidal', 'arcology', 'biome', 'props', 'scene',
        'renderer', 'camera', 'resetAt', 'surface', 'life', 'city', 'streets', 'optics', 'driver',
        'probeRT', 'envRT', 'advance', 'sync', 'atlas', 'hud', 'events', 'scheduler',
        'destructible', 'taxiService', 'taxiDrive',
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
      const v2Contexts = sim.v2Contexts;
      const v2Challenges = sim.v2Challenges;
      return {
        missing,
        missingFunctions,
        missingDataKeys,
        handleCount: required.length,
        dataKeys: Object.keys(data),
        panelTriggers,
        v1CompatibilityHandles: {
          persistenceUi: Boolean(sim.persistenceUi && sim.persistenceUi.panels
            && sim.persistenceUi.savePanel && sim.persistenceUi.loadPanel
            && sim.persistenceUi.profileExportPanel && sim.persistenceUi.profileImportPanel),
          profileTransfer: Boolean(sim.profileTransfer && sim.profileTransfer.service && sim.profileTransfer.store),
          fleet64: Boolean(sim.fleetActors && typeof sim.fleetActors.counts === 'function'),
          data: Boolean(sim.data && typeof sim.data === 'function'),
        },
        v2ContextsShape: Boolean(v2Contexts && v2Contexts.version === '356-v2-contexts-v1'
          && Array.isArray(v2Contexts.policyKeys) && v2Contexts.policyKeys.length === 32
          && Array.isArray(v2Contexts.unconsumedRKeys) && v2Contexts.unconsumedRKeys.length === 24
          && v2Contexts.index && v2Contexts.policy
          && typeof v2Contexts.publish === 'function' && typeof v2Contexts.getContext === 'function'),
        v2ChallengesShape: Boolean(v2Challenges && v2Challenges.version === '357-v2-challenges-v1'
          && v2Challenges.catalog && v2Challenges.catalog.count === 27
          && v2Challenges.v2Catalog && v2Challenges.v2Catalog.count === 15
          && v2Challenges.templates && v2Challenges.templates.length === 15
          && v2Challenges.coverage && typeof v2Challenges.validateCoverage === 'function'
          && v2Challenges.coveredKeys && v2Challenges.coveredKeys.length === 15
          && v2Challenges.uncoveredKeys && v2Challenges.uncoveredKeys.length === 41),
        fleetCounts: sim.fleetActors.counts(),
      };
    })()`);
    check(api.missing.length === 0, `missing ?test handles: ${api.missing.join(', ')}`, failures);
    check(api.missingFunctions.length === 0, `missing ?test functions: ${api.missingFunctions.join(', ')}`, failures);
    check(api.missingDataKeys.length === 0, `missing sim.data() keys: ${api.missingDataKeys.join(', ')}`, failures);
    check(api.v1CompatibilityHandles.persistenceUi && api.v1CompatibilityHandles.profileTransfer
      && api.v1CompatibilityHandles.fleet64 && api.v1CompatibilityHandles.data,
    `V1 compatibility ?test handles must remain present (${JSON.stringify(api.v1CompatibilityHandles)})`, failures);
    check(api.v2ContextsShape && api.v2ChallengesShape,
      `V2 diagnostic ?test handles must expose expected versions/catalog/coverage (${JSON.stringify({
        v2ContextsShape: api.v2ContextsShape, v2ChallengesShape: api.v2ChallengesShape,
      })})`, failures);
    check(api.panelTriggers.some((trigger) => trigger.id === 'kpi-trigger' && trigger.label === 'KPIs')
      && api.panelTriggers.some((trigger) => trigger.id === 'city-trigger' && trigger.label === 'City')
      && api.panelTriggers.some((trigger) => trigger.id === 'fleet-trigger' && trigger.label === 'Fleet/Rides')
      && api.panelTriggers.some((trigger) => trigger.id === 'company-trigger' && trigger.label === 'Company'),
    `native panel triggers must be KPIs/City/Fleet-Rides/Company: ${JSON.stringify(api.panelTriggers)}`, failures);

    // Shared page helpers for V1 state snapshots, fleet selection access, timing.
    await evaluate(`(() => {
      const sim = window.sim;
      const canon = (value) => JSON.stringify(value);
      const fnv = (text) => {
        let hash = 0x811c9dc5;
        for (let index = 0; index < text.length; index += 1) {
          hash ^= text.charCodeAt(index);
          hash = Math.imul(hash, 0x01000193) >>> 0;
        }
        return hash.toString(16).padStart(8, '0');
      };
      const sortedActors = () => sim.fleetActors.list()
        .map((actor) => ({
          vehicleId: actor.vehicleId,
          driverKind: actor.driverKind,
          classId: actor.classId,
          profileId: actor.profileId,
          incarnation: actor.incarnation,
        }))
        .sort((left, right) => (left.vehicleId < right.vehicleId ? -1 : left.vehicleId > right.vehicleId ? 1 : 0));
      const snapshotV1 = () => {
        const progress = sim.missions.progress;
        const campaign = sim.missions.campaign;
        return {
          tick: sim.data().tick,
          hero: { x: sim.state.x, z: sim.state.z, yaw: sim.state.yaw, speed: sim.state.speed },
          progressReadModel: progress.readModel(),
          unlocks: campaign.unlocks(),
          rewards: campaign.rewardRows(),
          progressSnapshot: progress.snapshot(),
          campaignReadModel: sim.missions.campaign.readModel(),
          campaignSnapshot: sim.missions.campaign.snapshot(),
          tutorialReadModel: sim.missions.tutorial.readModel(),
          tutorialSnapshot: sim.missions.tutorial.snapshot(),
          dailyReadModel: sim.missions.daily.readModel(),
          dailySnapshot: sim.missions.daily.snapshot(),
          fleetCounts: sim.fleetActors.counts(),
          fleet: sortedActors(),
          modesVehicles: sim.modes.listVehicles().map((vehicle) => vehicle.vehicleId).sort(),
        };
      };
      const v1Core = (snapshot) => {
        const copy = JSON.parse(JSON.stringify(snapshot));
        copy.tick = 0;
        copy.hero = null;
        return copy;
      };
      const v1Digest = (snapshot) => fnv(canon(v1Core(snapshot || snapshotV1())));
      const fleetAccess = () => {
        const actors = sim.fleetActors.list();
        const before = sim.fleetActors.report().selectedVehicleId;
        let selectedOk = 0;
        const failed = [];
        for (const actor of actors) {
          const result = sim.selectFleetVehicle(actor.vehicleId);
          if (result && result.ok === true && result.selectedVehicleId === actor.vehicleId) selectedOk += 1;
          else failed.push({ vehicleId: actor.vehicleId, reason: result && result.reason });
        }
        if (before !== null && before !== undefined) sim.selectFleetVehicle(before);
        else sim.selectFleetVehicle(null);
        const unlocks = sim.missions.campaign.unlocks();
        const taxiStats = sim.taxiService && typeof sim.taxiService.stats === 'function' ? sim.taxiService.stats() : null;
        const taxiHud = sim.taxiHud && typeof sim.taxiHud.readForHud === 'function' ? sim.taxiHud.readForHud() : null;
        return {
          counts: sim.fleetActors.counts(),
          taxis: actors.filter((actor) => actor.driverKind === 'TAXI').length,
          civilians: actors.filter((actor) => actor.driverKind === 'CIVILIAN').length,
          uniqueIds: new Set(actors.map((actor) => actor.vehicleId)).size,
          selectedOk,
          failed,
          blockedTaxis: unlocks.blockedTaxis,
          revoked: unlocks.revoked,
          allTaxisSelectable: unlocks.allTaxisSelectable,
          allVehiclesDrivable: unlocks.allVehiclesDrivable,
          baseAccessPreserved: unlocks.baseAccessPreserved,
          taxiHealthConsistent: Boolean(taxiStats && taxiStats.healthConsistent === true),
          taxiHubOk: Boolean(taxiHud && taxiHud.ok === true),
        };
      };
      const timingStats = (times) => {
        const sorted = times.slice().sort((left, right) => left - right);
        const total = times.reduce((sum, value) => sum + value, 0);
        return {
          count: times.length,
          totalMs: Math.round(total * 1000) / 1000,
          avgMs: Math.round((total / Math.max(1, times.length)) * 1000) / 1000,
          p50Ms: sorted.length ? Math.round(sorted[Math.ceil(0.50 * sorted.length) - 1] * 1000) / 1000 : null,
          p95Ms: sorted.length ? Math.round(sorted[Math.ceil(0.95 * sorted.length) - 1] * 1000) / 1000 : null,
          minMs: sorted.length ? Math.round(sorted[0] * 1000) / 1000 : null,
          maxMs: sorted.length ? Math.round(sorted[sorted.length - 1] * 1000) / 1000 : null,
        };
      };
      window.__relV2 = { canon, fnv, snapshotV1, v1Core, v1Digest, fleetAccess, timingStats };
      return true;
    })()`);

    // 2. Free drive sample with real key input + frame timing (V1 flow alongside V2).
    const beforeFree = await evaluate(`(() => {
      const sim = window.sim;
      sim.keys.clear();
      sim.controls.gas = 0; sim.controls.brake = 0; sim.controls.turn = 0; sim.controls.handbrake = 0;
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
      tickDelta: freeSample.endData.tick - freeSample.startData.tick,
      speedMps: Math.round(freeSample.speed * 100) / 100,
      movedM: Math.round(Math.hypot(
        freeSample.endPose.x - freeSample.startPose.x,
        freeSample.endPose.z - freeSample.startPose.z,
      ) * 100) / 100,
      displayFps: freeSample.endData.fps,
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
    await evaluate('window.sim.keys.clear()');

    // 3. Real race flow, pause/resume, KeyX free drive (V1 flow alongside V2).
    await pressKey('Enter', 'Enter', 13);
    const raceStarted = await waitUntilExpression(`(() => {
      const sim = window.sim;
      if (sim.race.mode === 'free' || !sim.started) return null;
      return { race: sim.race.mode, started: sim.started };
    })()`, 8000);
    const raceRacing = await waitUntilExpression(`(() => {
      const sim = window.sim;
      if (sim.race.mode !== 'racing') return null;
      return { race: sim.race.mode };
    })()`, 12000);
    await key('keyDown', 'KeyW', 'w', 87);
    await sleep(1000);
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

    // Pause the fixed loop now: V2 pure/diagnostic checks and panel flow must not
    // silently advance simulation ticks; the panel host owns pause transitions.
    await evaluate(`(() => {
      const sim = window.sim;
      sim.params.paused = true;
      sim.keys.clear();
      sim.controls.gas = 0; sim.controls.brake = 0; sim.controls.turn = 0; sim.controls.handbrake = 0;
      return { tick: sim.data().tick, paused: sim.params.paused };
    })()`);

    // 4. V2 355: full catalog, real V1 export + module-built fixture migration,
    // rollback, non-representable edit refusal, atomic failed migration and
    // V1-state invariance across V2 catalog operations.
    const v2CatalogResult = await evaluate(`(async () => {
      const sim = window.sim;
      const rel = window.__relV2;
      const canon = rel.canon;
      const out = { failures: [], checks: {}, data: {} };
      const check = (condition, message, detail) => {
        if (!condition) out.failures.push(detail ? message + ': ' + JSON.stringify(detail) : message);
      };
      const paramsV1 = await import('/src/sim/parameters.js');
      const paramsV2 = await import('/src/sim/parameters-v2.js');
      const profilesMod = await import('/src/sim/profiles.js');
      const profileTransferMod = await import('/src/core/profile-transfer.js');
      const persistenceMod = await import('/src/core/persistence.js');
      const profileStoreMod = await import('/src/core/profile-store.js');
      const before = rel.snapshotV1();
      const beforeDigest = rel.v1Digest(before);
      window.__relV2.v1BeforeV2 = before;
      const tickBefore = sim.data().tick;

      // Full 80-key V2 catalog: 24 unchanged M + 56 documented reserved R keys.
      check(paramsV2.V2_PARAMETER_TOTAL_KEYS === 80 && paramsV2.V2_PARAMETER_SCHEMA_KEYS.length === 80
        && new Set(paramsV2.V2_PARAMETER_SCHEMA_KEYS).size === 80, 'V2 catalog must define 80 unique keys');
      check(paramsV2.V2_INITIAL_PARAMETER_KEYS.length === 24 && paramsV1.V1_PARAMETER_KEYS.length === 24,
        'V2/V1 initial M key count must be 24');
      check(paramsV2.V2_RESERVED_PARAMETER_KEYS.length === 56, 'V2 catalog must define 56 R keys');
      check(paramsV2.V2_PARAMETER_SCHEMA.schemaVersion === 2 && paramsV2.V2_PARAMETER_SCHEMA.catalogVersion === 2
        && paramsV2.V2_PARAMETER_UNITS === 'SI', 'V2 schema/catalog version must be 2 and SI');
      const catalogSelf = paramsV2.validateCatalogV2(paramsV2.V2_PARAMETER_CATALOG);
      check(catalogSelf.ok === true, 'V2 catalog self-validation must pass', catalogSelf);
      const v2M = paramsV2.V2_PARAMETER_DEFINITIONS.filter((definition) => definition.stage === 'M');
      check(v2M.length === 24 && v2M.every((definition, index) => (
        definition === paramsV1.PARAMETER_DEFINITIONS[index]
        || canon(definition) === canon(paramsV1.PARAMETER_DEFINITIONS[index])
      )), 'all 24 M definitions must be identical to V1 definitions');
      const rDefs = paramsV2.V2_RESERVED_PARAMETER_DEFINITIONS;
      check(rDefs.length === 56 && rDefs.every((definition) => (
        definition.stage === 'R'
        && definition.status === 'RESERVED'
        && definition.implemented === false
        && definition.estimable === false
        && definition.learnable === false
        && definition.reserved === true
        && definition.initialLearningTarget === false
        && definition.evidence === null
        && typeof definition.unit === 'string' && definition.unit.length > 0
        && Number.isFinite(definition.default)
        && Number.isFinite(definition.min) && Number.isFinite(definition.max)
        && definition.default >= definition.min && definition.default <= definition.max
      )), 'all 56 R definitions must be reserved/unimplemented/not estimable/learnable with evidence null');
      const capKeys = Object.keys(paramsV2.V2_PARAMETER_CAPABILITY_REGISTRY);
      check(capKeys.length === 24 && capKeys.every((key) => paramsV1.V1_PARAMETER_KEYS.includes(key)),
        'V2 capability registry must contain only the 24 V1 M keys', { capKeys });
      const boundaryBad = paramsV2.V2_RESERVED_PARAMETER_KEYS.filter((key) => {
        const boundary = paramsV2.getV2EstimationBoundary(key, { unit: paramsV2.getParameterV2(key).unit });
        return !(boundary.ok === false && boundary.allowed === false
          && boundary.status === 'REFUSED' && boundary.reason === 'NOT_IMPLEMENTED'
          && boundary.code === 'RESERVED' && boundary.implemented === false
          && boundary.estimable === false && boundary.learnable === false
          && boundary.value === null && boundary.evidence === null && boundary.estimator === null
          && boundary.published === false);
      });
      check(boundaryBad.length === 0, 'all 56 R keys must be refused by estimation boundary', boundaryBad.slice(0, 5));
      const mBoundary = paramsV2.getV2EstimationBoundary('speed_delta_urban', { unit: 'm/s' });
      check(mBoundary.ok === true && mBoundary.status === 'DELEGATE_V1_ESTIMATOR'
        && mBoundary.delegate === 'V1_ESTIMATOR', 'M key must delegate to unchanged V1 estimator', mBoundary);
      check(paramsV2.getV2EstimationBoundary('overtake_speed_bonus', { unit: 'km/h' }).reason === 'UNIT_MISMATCH',
        'R estimation boundary must refuse wrong units');
      check(paramsV2.getV2EstimationBoundary('not_a_key', { unit: 'm/s' }).reason === 'UNKNOWN_PARAMETER',
        'estimation boundary must refuse unknown key');
      check(paramsV2.validateParameterValueV2('speed_delta_urban', 0, { unit: 'km/h' }).reason === 'UNIT_MISMATCH',
        'V2 value validation must refuse wrong unit');
      check(paramsV2.validateParameterValueV2('not_a_key', 0).reason === 'UNKNOWN_PARAMETER',
        'V2 value validation must refuse unknown key');

      // Real live V1 profile export document (repository/service path).
      const liveProfileId = sim.learning.barrier.getState().profileId;
      const seed = await sim.profileTransfer.seed();
      check(seed.ok === true, 'profile transfer seed must succeed', seed);
      const liveExport = await sim.profileTransfer.service.exportProfile({
        profileId: liveProfileId,
        createdAt: '2026-12-20T00:00:00.000Z',
        playerId: 'player:local',
      });
      check(liveExport.ok === true && liveExport.document, 'live V1 profile export must succeed', {
        code: liveExport.code, reason: liveExport.reason,
      });
      if (liveExport.ok === true) {
        const doc = liveExport.document;
        check(doc.schemaVersion === 1 && doc.units === 'SI'
          && doc.profile.profileId === liveProfileId && doc.profile.versions.length >= 1
          && doc.profile.versions.every((version) => version.schemaVersion === 1
            && version.catalogVersion === 1 && version.units === 'SI'),
        'live profile export must be a valid V1 profile document', {
          schemaVersion: doc.schemaVersion, versions: doc.profile.versions.length,
          versionCatalog: doc.profile.versions[0] ? doc.profile.versions[0].catalogVersion : null,
        });
        const liveMigrated = profileTransferMod.migrateProfileDocumentV1ToV2Catalog(doc);
        const liveRollback = liveMigrated.ok === true
          ? profileTransferMod.rollbackProfileV2ToV1(liveMigrated.document) : null;
        check(liveMigrated.ok === true && liveMigrated.schemaVersion === 2 && liveMigrated.catalogVersion === 2
          && liveRollback && liveRollback.ok === true && canon(liveRollback.document) === canon(doc),
        'live V1 export must migrate and roll back byte-identically', {
          migrated: liveMigrated.ok, rollback: liveRollback && liveRollback.ok,
        });
        out.data.liveExport = {
          profileId: liveProfileId,
          schemaVersion: doc.schemaVersion,
          catalogVersion: doc.profile.versions[0] ? doc.profile.versions[0].catalogVersion : null,
          versions: doc.profile.versions.length,
          checksum: doc.checksum,
          bytes: new TextEncoder().encode(profileTransferMod.serializeProfileExportDocument(doc)).length,
          migratedOk: liveMigrated.ok === true,
          rollbackExact: Boolean(liveRollback && liveRollback.ok === true && canon(liveRollback.document) === canon(doc)),
        };
      }

      // Real module-built V1 chain fixture (base + MANUAL_TUNING + LEARNED provenance).
      const profileId = 'profile:release-v2-fixture';
      const engineVersion = 'engine-1';
      const store = profilesMod.createProfileStore({
        engineVersion,
        validateDelta: profilesMod.validateProfileDelta,
      });
      const baseParameters = Object.fromEntries(
        paramsV1.V1_PARAMETER_KEYS.map((key) => [key, paramsV1.getParameter(key).default]),
      );
      const baseResult = store.createBase({
        profileId,
        versionId: 'v1',
        reason: 'BASE',
        parameters: baseParameters,
      });
      check(baseResult.ok === true, 'fixture V1 base version must create', { code: baseResult.code });
      let manualVersion = null;
      let learnedVersion = null;
      if (baseResult.ok === true) {
        const manualResult = store.derive({
          baseVersionId: 'v1',
          profileId,
          profileVersionId: 'v2',
          validator: { contract: 'release-v2-probe', version: 1 },
          segmentId: null,
          interventionId: 'intervention-v2',
          reason: 'MANUAL_TUNING',
          origin: profilesMod.PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
          changes: [{
            key: 'speed_delta_urban',
            unit: 'm/s',
            oldValue: baseResult.version.parameters.speed_delta_urban,
            newValue: 2,
          }],
        });
        check(manualResult.ok === true, 'fixture V1 manual version must derive', { code: manualResult.code });
        if (manualResult.ok === true) {
          manualVersion = manualResult.version;
          const gapKey = 'following_min_gap';
          const learningResult = store.derive({
            baseVersionId: 'v2',
            profileId,
            profileVersionId: 'v3',
            validator: { contract: 'learning-candidate-v1', version: 1 },
            segmentId: 'segment-v3',
            interventionId: null,
            reason: 'LEARNING',
            origin: profilesMod.PROFILE_VALUE_ORIGINS.LEARNED,
            changes: [{
              key: gapKey,
              unit: paramsV1.getParameter(gapKey).unit,
              oldValue: manualVersion.parameters[gapKey],
              newValue: manualVersion.parameters[gapKey] + 1,
              origin: profilesMod.PROFILE_VALUE_ORIGINS.LEARNED,
              reason: 'LEARNING',
              evidence: { episodes: 4, quality: 0.8 },
            }],
          });
          check(learningResult.ok === true, 'fixture V1 learned version must derive', { code: learningResult.code });
          if (learningResult.ok === true) learnedVersion = learningResult.version;
        }
      }
      const chainVersions = [baseResult.version, manualVersion, learnedVersion].filter(Boolean);
      let v1Doc = null;
      if (chainVersions.length === 3) {
        const built = profileTransferMod.buildProfileExportDocument({
          engineVersion,
          createdAt: '2026-12-20T00:00:00.000Z',
          profileId,
          playerId: 'player:local',
          versions: chainVersions,
        });
        check(built.ok === true, 'fixture V1 export document must build', {
          code: built.code, reason: built.reason, path: built.path,
        });
        if (built.ok === true) v1Doc = built.document;
      }
      const fixture = { built: Boolean(v1Doc) };
      if (v1Doc) {
        const v1Text = canon(v1Doc);
        const inputBefore = canon(v1Doc);
        const fileBytes = new TextEncoder().encode(profileTransferMod.serializeProfileExportDocument(v1Doc)).length;
        const migrated = profileTransferMod.migrateProfileDocumentV1ToV2Catalog(v1Doc);
        check(migrated.ok === true && migrated.status === 'MIGRATED'
          && migrated.schemaVersion === 2 && migrated.catalogVersion === 2
          && migrated.strategy === 'CATALOG_DEFAULTS' && migrated.sourceUntouched === true,
        'V1->V2 catalog migration must succeed with CATALOG_DEFAULTS', {
          code: migrated.code, reason: migrated.reason, message: migrated.message,
        });
        let preserved = false;
        let defaultsMarked = false;
        let reservedUnset = false;
        let rollbackExact = false;
        let editRefused = null;
        let reservedUnsetRollbackExact = false;
        let unknownKeyRefusal = null;
        let wrongUnitRefusal = null;
        if (migrated.ok === true) {
          check(canon(v1Doc) === inputBefore && canon(v1Doc) === v1Text, 'migration must not mutate source document');
          const v2 = migrated.document;
          check(v2.schemaVersion === 2 && v2.catalogVersion === 2 && v2.units === 'SI'
            && v2.migratedFrom && v2.migratedFrom.checksum === v1Doc.checksum
            && canon(v2.migratedFrom.document) === v1Text,
          'migrated V2 document must embed exact V1 source in migratedFrom');
          preserved = v2.profile.versions.length === v1Doc.profile.versions.length
            && v2.profile.versions.every((version, index) => {
              const beforeVersion = v1Doc.profile.versions[index];
              return version.versionId === beforeVersion.versionId
                && version.parentVersionId === beforeVersion.parentVersionId
                && version.depth === beforeVersion.depth
                && version.schemaVersion === 2 && version.catalogVersion === 2
                && version.units === 'SI'
                && canon(version.provenance) === canon(beforeVersion.provenance)
                && canon(version.sourceSegmentIds) === canon(beforeVersion.sourceSegmentIds)
                && canon(version.sourceInterventionIds) === canon(beforeVersion.sourceInterventionIds)
                && (beforeVersion.delta === null
                  ? version.delta === null
                  : canon(version.delta) === canon(beforeVersion.delta))
                && paramsV1.V1_PARAMETER_KEYS.every((key) => (
                  version.parameters[key] === beforeVersion.parameters[key]
                  && canon(version.evidenceByParameter[key]) === canon(beforeVersion.evidenceByParameter[key])
                ));
            });
          check(preserved, 'migration must preserve V1 values/units/provenance/history');
          defaultsMarked = v2.profile.keyStates
            && Object.keys(v2.profile.keyStates).length === 80
            && paramsV1.V1_PARAMETER_KEYS.every((key) => {
              const state = v2.profile.keyStates[key];
              return state && state.state === 'SUPPORTED' && state.origin === 'INHERITED_V1';
            })
            && paramsV2.V2_RESERVED_PARAMETER_KEYS.every((key) => {
              const state = v2.profile.keyStates[key];
              return state && state.state === 'DEFAULT_ONLY' && state.origin === 'DEFAULT';
            })
            && v2.profile.versions.every((version) => paramsV2.V2_RESERVED_PARAMETER_KEYS.every((key) => {
              const definition = paramsV2.getParameterV2(key);
              const evidence = version.evidenceByParameter[key];
              return version.parameters[key] === definition.default
                && evidence && evidence.key === key && evidence.unit === definition.unit
                && evidence.origin === 'DEFAULT' && evidence.reason === 'CATALOG_DEFAULT'
                && evidence.segmentId === null && evidence.interventionId === null
                && evidence.evidence === null && evidence.defaulted === true
                && !('confidence' in evidence) && !('uncertainty' in evidence)
                && !('samples' in evidence) && !('episodes' in evidence);
            }));
          check(defaultsMarked, 'CATALOG_DEFAULTS must mark all 56 missing R keys DEFAULT/CATALOG_DEFAULT with evidence null');
          const rolled = profileTransferMod.rollbackProfileV2ToV1(v2);
          check(rolled.ok === true && rolled.status === 'ROLLED_BACK' && rolled.restored === true
            && rolled.checksum === v1Doc.checksum && canon(rolled.document) === v1Text,
          'rollbackProfileV2ToV1 must restore exact V1 document/checksum', { code: rolled.code, reason: rolled.reason });
          rollbackExact = rolled.ok === true && canon(rolled.document) === v1Text;

          const unset = profileTransferMod.migrateProfileDocumentV1ToV2Catalog(v1Doc, {
            missingKeyStrategy: 'RESERVED_UNSET',
          });
          if (unset.ok === true) {
            const unsetV2 = unset.document;
            reservedUnset = Object.keys(unsetV2.profile.reservedKeys).length === 56
              && paramsV2.V2_RESERVED_PARAMETER_KEYS.every((key) => (
                unsetV2.profile.reservedKeys[key] === null
                && unsetV2.profile.reservedKeyStates[key] === 'RESERVED_UNSET'
                && unsetV2.profile.keyStates[key].state === 'RESERVED'
                && unsetV2.profile.keyStates[key].origin === 'UNSET'
                && unsetV2.profile.versions.every((version) => (
                  !Object.prototype.hasOwnProperty.call(version.parameters, key)
                  && !Object.prototype.hasOwnProperty.call(version.evidenceByParameter, key)
                ))
              ));
            check(reservedUnset, 'RESERVED_UNSET must leave all 56 R keys null/**RESERVED_UNSET** without inventing values');
            const unsetRollback = profileTransferMod.rollbackProfileV2ToV1(unsetV2);
            reservedUnsetRollbackExact = unsetRollback.ok === true && canon(unsetRollback.document) === v1Text;
            check(reservedUnsetRollbackExact, 'RESERVED_UNSET rollback must restore exact V1');
          } else {
            check(false, 'RESERVED_UNSET migration must succeed', { code: unset.code, reason: unset.reason });
          }

          // Post-migration edits (validly re-sealed) are not representable in V1.
          const edited = JSON.parse(JSON.stringify(v2));
          const editedVersion = JSON.parse(JSON.stringify(edited.profile.versions[0]));
          editedVersion.parameters.overtake_speed_bonus = 3;
          delete editedVersion.checksum;
          edited.profile.versions[0] = JSON.parse(JSON.stringify(profilesMod.sealProfileVersionRecord(editedVersion)));
          delete edited.checksum;
          edited.checksum = profileTransferMod.computeProfileExportChecksum(edited);
          const refusedEdit = profileTransferMod.rollbackProfileV2ToV1(edited);
          editRefused = { ok: refusedEdit.ok, code: refusedEdit.code, reason: refusedEdit.reason };
          check(refusedEdit.ok === false && refusedEdit.code === 'MIGRATION_NOT_REPRESENTABLE',
            'edited migrated V2 document must refuse rollback with MIGRATION_NOT_REPRESENTABLE', editRefused);

          // Corrupted V1 source unknown key / wrong unit refusals.
          const mutateAndSeal = (mutator) => {
            const copy = JSON.parse(JSON.stringify(v1Doc));
            const version = JSON.parse(JSON.stringify(copy.profile.versions[0]));
            mutator(version);
            delete version.checksum;
            copy.profile.versions[0] = JSON.parse(JSON.stringify(profilesMod.sealProfileVersionRecord(version)));
            delete copy.checksum;
            copy.checksum = profileTransferMod.computeProfileExportChecksum(copy);
            return copy;
          };
          const unknownSource = mutateAndSeal((version) => {
            version.parameters.not_a_parameter = 1;
          });
          const unknownRes = profileTransferMod.migrateProfileDocumentV1ToV2Catalog(unknownSource);
          unknownKeyRefusal = { ok: unknownRes.ok, code: unknownRes.code };
          check(unknownRes.ok === false && unknownRes.code === 'UNKNOWN_PARAMETER',
            'migration must refuse unknown V1 key with UNKNOWN_PARAMETER', unknownKeyRefusal);
          const wrongUnitSource = mutateAndSeal((version) => {
            version.evidenceByParameter.speed_delta_urban.unit = 'km/h';
          });
          const wrongUnitRes = profileTransferMod.migrateProfileDocumentV1ToV2Catalog(wrongUnitSource);
          wrongUnitRefusal = { ok: wrongUnitRes.ok, code: wrongUnitRes.code };
          check(wrongUnitRes.ok === false && wrongUnitRes.code === 'UNIT_MISMATCH',
            'migration must refuse wrong V1 unit with UNIT_MISMATCH', wrongUnitRefusal);
        }

        // Atomic migration over a real in-page repository transaction port:
        // pre-commit failure => zero writes/source untouched/retryable; retry
        // succeeds with one meta row; repeat deduplicates; stored doc rolls back.
        const adapter = persistenceMod.createMemoryStorageAdapter();
        const repo = persistenceMod.createPersistenceRepository({ adapter });
        const opened = await repo.open();
        const claimed = await repo.claim();
        check(opened.ok === true && claimed.ok === true, 'in-page memory repository must open/claim for atomic migration');
        const profileService = profileStoreMod.createProfilePersistence({ repository: repo, engineVersion });
        const imported = await profileService.importProfileVersions({ profileId, versions: chainVersions });
        check(imported.status === 'COMMITTED' && imported.ok === true,
          'fixture V1 versions must persist in memory repository', { code: imported.code, reason: imported.reason });
        const profilesBefore = canon(await repo.getAll('profiles'));
        const activationsBefore = canon(await repo.getAll('profileActivations'));
        const sourceBefore = canon(v1Doc);
        const targetKey = 'profile-v2-migration:' + profileId;
        const failedAtomic = await profileTransferMod.commitProfileDocumentV1ToV2Migration(v1Doc, {
          repository: repo,
          writeOptions: { crashAt: 'beforeCommit' },
        });
        const metaAfterFail = await repo.get('meta', targetKey);
        const profilesAfterFail = canon(await repo.getAll('profiles'));
        const activationsAfterFail = canon(await repo.getAll('profileActivations'));
        const sourceAfterFail = canon(v1Doc);
        const failedAtomicOk = failedAtomic.ok === false && failedAtomic.code === 'MIGRATION_FAILED'
          && failedAtomic.status === 'FAILED' && failedAtomic.rowsWritten === 0
          && failedAtomic.retryable === true && failedAtomic.sourceUntouched === true
          && failedAtomic.sourceUnchanged === true && failedAtomic.committed === false
          && failedAtomic.rolledBack === true && metaAfterFail === undefined
          && profilesBefore === profilesAfterFail && activationsBefore === activationsAfterFail
          && sourceBefore === sourceAfterFail;
        check(failedAtomicOk, 'failed atomic migration must leave source byte-identical with zero writes', {
          code: failedAtomic.code, status: failedAtomic.status, rowsWritten: failedAtomic.rowsWritten,
          retryable: failedAtomic.retryable, metaRow: Boolean(metaAfterFail),
          profilesSame: profilesBefore === profilesAfterFail,
          activationsSame: activationsBefore === activationsAfterFail,
          sourceSame: sourceBefore === sourceAfterFail,
        });
        const retried = await profileTransferMod.migrateProfileDocumentV1ToV2Atomic(v1Doc, { repository: repo });
        const storedRow = await repo.get('meta', targetKey);
        const storedRollback = storedRow && storedRow.migratedDocument
          ? profileTransferMod.rollbackProfileV2ToV1(storedRow.migratedDocument) : null;
        const retryOk = retried.ok === true && retried.status === 'MIGRATED'
          && retried.schemaVersion === 2 && retried.catalogVersion === 2
          && retried.rowsWritten === 1 && retried.sourceUntouched === true
          && retried.sourceChecksum === v1Doc.checksum
          && storedRow && storedRow.kind === 'profile-v2-migration'
          && storedRow.sourceChecksum === v1Doc.checksum
          && storedRow.targetChecksum === retried.checksum
          && storedRollback && storedRollback.ok === true
          && canon(storedRollback.document) === sourceBefore
          && canon(v1Doc) === sourceBefore
          && profilesBefore === canon(await repo.getAll('profiles'))
          && activationsBefore === canon(await repo.getAll('profileActivations'));
        check(retryOk, 'retry after failed atomic migration must succeed with one meta row and exact rollback', {
          code: retried.code, rowsWritten: retried.rowsWritten,
          stored: Boolean(storedRow), rollback: storedRollback && storedRollback.ok,
        });
        const again = await profileTransferMod.commitProfileDocumentV1ToV2Migration(v1Doc, { repository: repo });
        check(again.ok === true && again.deduplicated === true && again.rowsWritten === 0,
          'repeated atomic migration must deduplicate with zero extra writes', {
            ok: again.ok, deduplicated: again.deduplicated, rowsWritten: again.rowsWritten,
          });

        fixture.built = true;
        fixture.fileBytes = fileBytes;
        fixture.preserved = preserved;
        fixture.defaultsMarked = defaultsMarked;
        fixture.reservedUnset = reservedUnset;
        fixture.rollbackExact = rollbackExact;
        fixture.reservedUnsetRollbackExact = reservedUnsetRollbackExact;
        fixture.editRefused = editRefused;
        fixture.unknownKeyRefusal = unknownKeyRefusal;
        fixture.wrongUnitRefusal = wrongUnitRefusal;
        fixture.atomic = {
          port: 'in-page createPersistenceRepository + createMemoryStorageAdapter runTransaction (real beforeCommit crash injection)',
          failedZeroWrites: failedAtomicOk,
          retryOk,
          deduplicated: again.ok === true && again.deduplicated === true,
          rowsWrittenAfterRetry: retried.rowsWritten,
          rolledBackStoredExact: Boolean(storedRollback && storedRollback.ok === true),
        };
      }
      out.data.fixture = fixture;

      const after = rel.snapshotV1();
      const afterDigest = rel.v1Digest(after);
      const tickAfter = sim.data().tick;
      const v1StateUnchanged = beforeDigest === afterDigest && tickBefore === tickAfter;
      check(v1StateUnchanged, 'V2 355 catalog/migration operations must not alter V1 XP/progress/unlocks/vehicles/tick', {
        beforeDigest, afterDigest, tickBefore, tickAfter,
      });
      out.data.v1State = {
        beforeDigest,
        afterDigest,
        tickBefore,
        tickAfter,
        unchanged: v1StateUnchanged,
        xpBalanceMicroXp: before.progressReadModel.balanceMicroXp,
        unlocksBlockedTaxis: before.unlocks.blockedTaxis,
        fleetCounts: before.fleetCounts,
      };
      out.checks.catalogSelfValid = catalogSelf.ok === true;
      return out;
    })()`);
    for (const failure of v2CatalogResult.failures) failures.push(failure);

    // 5. V2 356: extended contexts, shared policy, V1 baseline, caps/refusals,
    // determinism across 120 consecutive ticks + independent fresh module run.
    const v2ContextsResult = await evaluate(`(async () => {
      const sim = window.sim;
      const rel = window.__relV2;
      const canon = rel.canon;
      const out = { failures: [], checks: {}, data: {} };
      const check = (condition, message, detail) => {
        if (!condition) out.failures.push(detail ? message + ': ' + JSON.stringify(detail) : message);
      };
      const v2ContextsMod = await import('/src/sim/autonomy/v2-contexts.js');
      const policyKeysMod = await import('/src/sim/autonomy/v2-policy-keys.js');
      const paramsV2 = await import('/src/sim/parameters-v2.js');
      const paramsV1 = await import('/src/sim/parameters.js');
      const signalPolicyMod = await import('/src/sim/autonomy/signal-policy.js');
      const stopPolicyMod = await import('/src/sim/autonomy/stop-policy.js');
      const yieldPolicyMod = await import('/src/sim/autonomy/yield-policy.js');
      const serviceZonesMod = await import('/src/sim/service-zones.js');
      const beforeDigest = rel.v1Digest();
      const tickBefore = sim.data().tick;

      check(v2ContextsMod.V2_CONTEXTS_TICK_HZ === 120
        && Math.abs(v2ContextsMod.V2_CONTEXTS_FIXED_DT - 1 / 120) < 1e-12,
      'V2 contexts must run on the fixed 120 Hz tick domain');
      const coveredKeys = policyKeysMod.V2_CONTEXT_POLICY_KEYS;
      const unconsumedKeys = policyKeysMod.V2_CONTEXT_UNCONSUMED_R_KEYS;
      check(coveredKeys.length === 32 && unconsumedKeys.length === 24
        && new Set(coveredKeys).size === 32 && new Set(unconsumedKeys).size === 24
        && coveredKeys.every((key) => !unconsumedKeys.includes(key)),
      'V2 contexts must consume exactly 32 covered R keys and leave 24 unconsumed');
      const groups = policyKeysMod.V2_CONTEXT_KEY_GROUPS;
      const grouped = Object.values(groups).flat();
      check(grouped.length === 32 && new Set(grouped).size === 32
        && grouped.every((key) => coveredKeys.includes(key)),
      'V2 context key groups must exactly partition the 32 covered R keys', { grouped: grouped.length });
      const grouping = {
        pedestrians: groups.PEDESTRIANS.length,
        hazards: groups.HAZARDS.length,
        routing: groups.ROUTING.length,
        signalYieldStop: groups.SIGNAL_YIELD_STOP.length,
        serviceStops: groups.SERVICE_STOPS.length,
      };
      check(grouping.pedestrians === 6 && grouping.hazards === 2 && grouping.routing === 8
        && grouping.signalYieldStop === 8 && grouping.serviceStops === 8,
      'V2 context key groups must keep documented 6/2/8/8/8 coverage', grouping);

      // Profile compilation: all 32 covered keys accepted; all 24 unconsumed refused.
      const defaultsProfile = v2ContextsMod.makeV2ContextProfile();
      const coveredCompileBad = coveredKeys.filter((key) => {
        const compiled = v2ContextsMod.compileV2ContextProfile({
          ...defaultsProfile,
          checksum: undefined,
          parameters: { [key]: paramsV2.V2_PARAMETER_DEFAULTS[key] },
        }, { requiredKeys: [key] });
        return !(compiled.ok === true && compiled.values[key] === paramsV2.V2_PARAMETER_DEFAULTS[key]);
      });
      check(coveredCompileBad.length === 0, 'all 32 covered R keys must compile from real catalog defaults', coveredCompileBad.slice(0, 5));
      const unconsumedBad = unconsumedKeys.filter((key) => {
        const compiled = v2ContextsMod.compileV2ContextProfile({
          ...defaultsProfile,
          checksum: undefined,
          parameters: { [key]: 1 },
        });
        return !(compiled.ok === false && compiled.reason === 'UNSUPPORTED_KEY');
      });
      check(unconsumedBad.length === 0, 'all 24 unconsumed R keys must be refused UNSUPPORTED_KEY', unconsumedBad.slice(0, 5));

      // Safety caps/floors fail closed.
      const capChecks = [
        ['red_run_gap_acceptance', 1, {}, 3, true],
        ['rolling_stop_speed', 4, {}, 2.5, true],
        ['blocked_intersection_entry_probability', 0.9, {}, 0.5, true],
        ['reverse_recovery_duration', 1, {}, 2.5, true],
        ['pickup_stop_precision', 0.01, {}, 0.05, true],
      ];
      const caps = {};
      for (const [key, raw, facts, expected, capped] of capChecks) {
        const resolved = v2ContextsMod.resolveV2SafetyCap(key, raw, facts);
        caps[key] = { ok: resolved.ok, effectiveValue: resolved.effectiveValue, capped: resolved.capped };
        check(resolved.ok === true && resolved.effectiveValue === expected && resolved.capped === capped,
          'safety cap/floor must apply fail-closed for ' + key, { resolved, expected, capped });
      }
      const reverseCap = v2ContextsMod.resolveV2SafetyCap('reverse_recovery_duration', 1, {});
      check(reverseCap.minimumTicks === 300, 'reverse recovery floor must be 300 ticks at 120 Hz', reverseCap);
      const priorityCap = v2ContextsMod.resolveV2SafetyCap('priority_assertiveness', 0.2, { yieldTimeGap: 2 });
      check(priorityCap.active === false && priorityCap.inert === true && priorityCap.effectiveYieldGapFloorS === 3,
        'priority assertiveness must be inert below yield_time_gap 3 s floor', priorityCap);
      check(v2ContextsMod.resolveV2SafetyCap('not_a_key', 1, {}).code === 'UNSUPPORTED_KEY',
        'safety cap must refuse unsupported key closed');

      // V1 baseline profile: no covered R keys, V1 signal/stop/yield byte-identical.
      const v1Parameters = {};
      for (const key of paramsV1.V1_PARAMETER_KEYS) v1Parameters[key] = paramsV1.PARAMETER_DEFAULTS[key];
      const v1Profile = {
        profileId: 'release-v2-v1-baseline',
        versionId: 'v1-baseline',
        schemaVersion: 1,
        catalogVersion: 1,
        units: 'SI',
        parameters: v1Parameters,
      };
      check(v2ContextsMod.profileHasCoveredV2Keys(v1Profile) === false,
        'V1 profile must be detected as having no covered R keys');
      const v1Compiled = v2ContextsMod.compileV2ContextProfile(v1Profile, { requiredKeys: ['speed_delta_urban'] });
      check(v1Compiled.ok === true && v1Compiled.isV1Profile === true,
        'V1 profile must compile as V1 baseline without R keys', { code: v1Compiled.code, reason: v1Compiled.reason });
      const policy = sim.v2Contexts.policy;
      const directSignal = signalPolicyMod.createSignalPolicy();
      const directStop = stopPolicyMod.createStopPolicy();
      const observationV1 = {
        sourceTick: 100, sessionId: 'session:local', worldEpoch: 0,
        vehicleId: 'v1-taxi', incarnation: 1,
        intersectionId: 'i1', movementId: 'm1', phaseStartedTick: 0, state: 'RED',
      };
      const signalInputs = [
        {
          decisionTick: 100, profile: v1Profile, profileVersionId: v1Profile.versionId,
          authority: 'AUTO', vehicleSeed: 11, speedMps: 5,
          stopLine: { id: 'line-1', distanceToStopLineM: 8 },
          observation: observationV1,
        },
        {
          decisionTick: 101, profile: v1Profile, profileVersionId: v1Profile.versionId,
          authority: 'AUTO', vehicleSeed: 11, speedMps: 5,
          stopLine: { id: 'line-1', distanceToStopLineM: 2 },
          observation: { ...observationV1, sourceTick: 101, phaseStartedTick: 0, state: 'GREEN' },
        },
      ];
      const v1SignalEqual = signalInputs.every((input) => canon(policy.evaluateSignal(input)) === canon(directSignal.evaluate(input)));
      check(v1SignalEqual, 'V1 profile signal base must be byte-identical to V1 signal policy');
      check(canon(policy.evaluateSignal(signalInputs[0])) === canon(directSignal.evaluate(signalInputs[0]))
        && policy.evaluateSignal(signalInputs[0]).schemaVersion === '305-signal-policy-v1',
      'V1 signal baseline must keep 305-signal-policy-v1 schema');
      const stopInput = {
        decisionTick: 100, authority: 'AUTO', profileVersionId: v1Profile.versionId,
        profile: v1Profile, vehicleSeed: 22, actor: { id: 'v1-taxi', incarnation: 1 },
        leaderStop: 'NONE',
        observation: {
          tick: 100, opportunityId: 'so-1', stopLineId: 'line-1',
          distanceToStopLineM: 4, speedMps: 2, stationaryDurationS: null, crossed: false,
        },
      };
      const v1StopEqual = canon(policy.evaluateStop(stopInput)) === canon(directStop.evaluate(stopInput))
        && canon(policy.evaluateStop({ ...stopInput, leaderStop: 'LEADER_OR_QUEUE', observation: null }))
          === canon(directStop.evaluate({ ...stopInput, leaderStop: 'LEADER_OR_QUEUE', observation: null }));
      check(v1StopEqual, 'V1 profile stop baseline must be byte-identical to V1 stop policy');
      const yieldPacket = {
        schemaVersion: 1,
        units: 'SI',
        sessionId: 'session:local',
        worldEpoch: 0,
        observationTick: 100,
        decisionTick: 100,
        authority: 'AUTO',
        profileVersionId: v1Profile.versionId,
        profile: v1Profile,
        discontinuity: false,
        subject: {
          vehicleId: 'v1-taxi', incarnation: 1, driverKind: 'TAXI', speedMps: 4,
          intersectionId: 'i1', movementId: 'm1',
          intervals: [{ relationId: 'rel-1', enterS: 0, exitS: 1 }],
        },
        traffic: [],
        coverage: { kind: 'COMPLETE_REGISTRY', complete: true, tick: 100, horizonS: 20 },
      };
      const v1YieldEqual = canon(policy.evaluateYieldPacket(yieldPacket)) === canon(yieldPolicyMod.evaluateYieldPolicy(yieldPacket));
      check(v1YieldEqual, 'V1 profile yield packet baseline must be byte-identical to V1 yield policy');
      const v1SourceUrls = [
        '/src/sim/parameters.js',
        '/src/sim/autonomy/signal-policy.js',
        '/src/sim/autonomy/stop-policy.js',
        '/src/sim/autonomy/yield-policy.js',
        '/src/sim/challenges.js',
      ];
      const v1SourceTexts = await Promise.all(v1SourceUrls.map((url) => fetch(url).then((response) => response.text())));
      const v1ImportsOrMentionsV2 = v1SourceTexts.some((text) => /parameters-v2\.js|v2-contexts\.js|v2-policy-keys\.js/.test(text));
      check(!v1ImportsOrMentionsV2, 'V1 parameter/policy/challenge modules must not depend on V2 modules', {
        v1SourceUrls,
      });
      out.data.v1Baseline = {
        profileHasCoveredV2Keys: false,
        signalByteIdentical: v1SignalEqual,
        stopByteIdentical: v1StopEqual,
        yieldByteIdentical: v1YieldEqual,
        v1SignalSchema: policy.evaluateSignal(signalInputs[0]).schemaVersion,
        v1ModulesIndependentOfV2: !v1ImportsOrMentionsV2,
      };

      // Scenario runner: reusable for the live handle and an independent fresh
      // module-built index/policy run to prove repeated-run determinism.
      const runScenario = (handle, options) => {
        const scenario = { failures: [], data: {} };
        const sCheck = (condition, message, detail) => {
          if (!condition) scenario.failures.push(detail ? message + ': ' + JSON.stringify(detail) : message);
        };
        const zones = handle.serviceZones();
        sCheck(Array.isArray(zones) && zones.length === 24, 'V2 index must derive from 24 real service zones', { zones: zones.length });
        const pickupZones = zones.filter((zone) => zone.kind !== 'DROPOFF');
        const dropoffZones = zones.filter((zone) => zone.kind !== 'PICKUP');
        sCheck(pickupZones.length > 0 && dropoffZones.length > 0, 'real pickup/dropoff service zones must exist');
        const pickup = pickupZones[0];
        let dropoff = dropoffZones[0];
        let bestDist = Infinity;
        for (const zone of dropoffZones) {
          const distance = Math.hypot(zone.anchor[0] - pickup.anchor[0], zone.anchor[2] - pickup.anchor[2]);
          if (distance < bestDist) { bestDist = distance; dropoff = zone; }
        }
        const profile = handle.makeProfile({
          overrides: {
            pedestrian_clearance: 4,
            pedestrian_yield_probability: 1,
            emergency_brake_intensity: 0.5,
            evasive_steer_willingness: 1,
            horn_use_probability: 1,
            obstacle_clearance: 2,
            hazard_reaction_delay: 0.5,
            route_time_weight: 0.6,
            route_distance_weight: 0.3,
            reroute_patience: 20,
            yellow_stop_probability: 1,
            yellow_commit_time: 2,
            red_stop_probability: 0,
            red_run_gap_acceptance: 3,
            pickup_approach_speed: 3,
            pickup_curb_distance: 0.5,
            pickup_stop_precision: 0.5,
            pickup_dwell_time: 3,
            occupied_acceleration_scale: 1.5,
            occupied_lateral_accel_scale: 1.5,
            desired_acceleration: 4,
            comfort_deceleration: 2,
          },
        });
        const permissions = {
          evasiveSteer: 'ALLOWED', evasiveSide: 'LEFT', horn: 'ALLOWED',
          uTurn: 'ALLOWED', reverseRecovery: 'ALLOWED', blockedIntersectionEntry: 'ALLOWED',
        };
        const technical = { maxAccelerationMps2: 3.2, maxDecelerationMps2: 3.2, maxLateralAccelMps2: 2.5 };
        const makeActor = (id, kind, access, tick) => ({
          id, incarnation: 1, kind, access, authority: 'AUTO', tick,
          pos: [pickup.anchor[0], pickup.anchor[1], pickup.anchor[2]],
          heading: pickup.headingRad,
          speedMps: 4, trackM: 1.6, radiusM: 1.2, technical,
        });
        const square = (cx, cz, half) => [
          [cx - half, cz - half], [cx + half, cz - half], [cx + half, cz + half], [cx - half, cz + half],
        ];
        const tick0 = 5000;
        const actors0 = [
          makeActor('probe-taxi', 'TAXI', 'TAXI', tick0),
          makeActor('probe-civil', 'CIVILIAN', 'CIVIL', tick0),
          makeActor('probe-player', 'PLAYER', 'CIVIL', tick0),
          makeActor('probe-generic', 'GENERIC', 'CIVIL', tick0),
        ];
        const crosswalk0 = {
          id: 'probe-cw', tick: tick0, polygon: square(pickup.anchor[0], pickup.anchor[2], 6),
          minHeightM: 0, maxHeightM: 3,
        };
        const pedestrian0 = {
          id: 'probe-ped', tick: tick0,
          pos: [pickup.anchor[0] + 1.8, pickup.anchor[1], pickup.anchor[2]],
          velocity: [0, 0, 0], heading: 0, radiusM: 0.4,
          conflictZoneId: 'probe-cw', crosswalkId: 'probe-cw',
          crossingIntent: 'CROSSING', stimulus: 'VISIBLE',
        };
        const hazard0 = {
          id: 'probe-hazard', tick: tick0, kind: 'OBSTACLE',
          geometry: { kind: 'SPHERE', centerM: [pickup.anchor[0] + 2.6, pickup.anchor[1], pickup.anchor[2]], radiusM: 0.5 },
          clearanceM: null, conflictZoneId: null, blocking: true,
          stimulus: 'VISIBLE', stimulusTick: tick0 - 10,
        };
        const route0 = {
          id: 'probe-route', actorId: 'probe-taxi', tick: tick0,
          originLaneId: pickup.laneId, destination: { zoneId: dropoff.zoneId },
          blocked: false, blockedLaneIds: [], trafficSeconds: {},
          uTurn: { available: false, laneId: null }, reverse: { available: false, laneId: null },
        };
        const service0 = {
          id: 'probe-service', actorId: 'probe-taxi', zoneId: pickup.zoneId, tick: tick0,
          targetKind: 'PICKUP', phase: 'APPROACH', distanceToAnchorM: 4,
          curbDistanceM: 0.5, dwellElapsedS: 0, stopConfirmed: false,
          rideStateConfirmed: false, passengerOccupied: false, speedMps: 2,
        };
        const complete = { actors: true, pedestrians: true, hazards: true, crosswalks: true, routes: true, serviceStops: true };
        const frame0 = {
          sessionId: 'session:local', worldEpoch: 0, tick: tick0, units: 'SI',
          actors: actors0, pedestrians: [pedestrian0], hazards: [hazard0],
          crosswalks: [crosswalk0], routes: [route0], serviceStops: [service0],
          completeness: complete,
        };
        let publishError = null;
        try { handle.publish(frame0); } catch (error) { publishError = error.code || error.message; }
        sCheck(publishError === null, 'valid V2 frame must publish', { publishError });
        const ctx0Taxi = handle.getContext('probe-taxi');
        sCheck(ctx0Taxi && ctx0Taxi.tick === tick0, 'index must return actor context at frame tick');
        const signature = (res) => canon({
          action: res.action, state: res.state, reasons: res.reasons, primaryReason: res.primaryReason,
          limits: res.limits, appliedParameters: res.appliedParameters, facts: res.facts,
          explanation: res.explanation ? {
            reasons: res.explanation.reasons,
            targets: res.explanation.targets.filter((target) => target.name !== 'actorKind'),
            influences: res.explanation.influences,
            behavior: res.explanation.behavior,
          } : null,
        });
        const actorDescriptor = (id, kind, access) => ({ id, incarnation: 1, kind, access, authority: 'AUTO' });

        // Pedestrians across all actor kinds: identical shared policy semantics.
        const pedCanonical = [];
        const pedByKind = {};
        let pedTaxiSignature = null;
        for (const [id, kind, access] of [
          ['probe-taxi', 'TAXI', 'TAXI'], ['probe-civil', 'CIVILIAN', 'CIVIL'],
          ['probe-player', 'PLAYER', 'CIVIL'], ['probe-generic', 'GENERIC', 'CIVIL'],
        ]) {
          const context = handle.getContext(id);
          const res = handle.policy.evaluatePedestrians({
            decisionTick: tick0, profile, profileVersionId: profile.versionId,
            actor: actorDescriptor(id, kind, access), vehicleSeed: 4242, context, permissions,
          });
          pedByKind[kind] = {
            status: res.status, action: res.action, reason: res.primaryReason,
            frozen: Object.isFrozen(res) && Object.isFrozen(res.explanation),
            explanationSchema: res.explanation && res.explanation.schemaVersion,
          };
          sCheck(res.status === 'DECIDED' && res.action === 'EMERGENCY_BRAKE'
            && res.primaryReason === 'PEDESTRIAN_CLEARANCE_FLOOR'
            && res.limits && res.limits.targetSpeedMps === 0
            && Math.abs(res.limits.clearanceFloorM - 2.1) < 1e-9,
          'pedestrian inside clearance floor must emergency-brake 0 m/s with track+0.5 floor (' + kind + ')', {
            status: res.status, action: res.action, reason: res.primaryReason, limits: res.limits,
          });
          sCheck(res.explanation && res.explanation.schemaVersion === '055-decision-explanation-v1'
            && Object.isFrozen(res.explanation),
          'pedestrian decision must carry immutable 055 explanation (' + kind + ')');
          if (pedTaxiSignature === null) pedTaxiSignature = signature(res);
          pedCanonical.push(canon({
            action: res.action,
            primaryReason: res.primaryReason,
            state: res.state,
            targetSpeedMps: res.limits && res.limits.targetSpeedMps,
            clearanceFloorM: res.limits && res.limits.clearanceFloorM,
            clearanceRequiredM: res.limits && res.limits.clearanceRequiredM,
            appliedParameters: res.appliedParameters,
            behaviorReason: res.explanation && res.explanation.behavior.reason,
            influenceKeys: res.explanation ? res.explanation.influences.map((entry) => entry.key) : [],
          }));
        }
        const pedSharedPolicy = pedCanonical.every((item) => item === pedCanonical[0]);
        sCheck(pedSharedPolicy, 'TAXI/CIVILIAN/PLAYER/GENERIC descriptors must share identical shared policy semantics');

        // Camera/renderer independence.
        let cameraIndependent = true;
        if (options.cameraCheck) {
          const cameraBefore = sim.camera.position.toArray();
          const quaternionBefore = sim.camera.quaternion.toArray();
          sim.camera.position.set(123.5, 77.25, -321.75);
          sim.camera.lookAt(0, 0, 0);
          sim.camera.updateMatrixWorld(true);
          const ctxAfterCamera = handle.getContext('probe-taxi');
          const after = handle.policy.evaluatePedestrians({
            decisionTick: tick0, profile, profileVersionId: profile.versionId,
            actor: actorDescriptor('probe-taxi', 'TAXI', 'TAXI'), vehicleSeed: 4242,
            context: ctxAfterCamera, permissions,
          });
          cameraIndependent = signature(after) === pedTaxiSignature;
          sim.camera.position.set(cameraBefore[0], cameraBefore[1], cameraBefore[2]);
          sim.camera.quaternion.set(quaternionBefore[0], quaternionBefore[1], quaternionBefore[2], quaternionBefore[3]);
          sim.camera.updateMatrixWorld(true);
          sCheck(cameraIndependent, 'camera movement must not alter V2 context/decisions');
        }

        // Hazard reaction delay then brake/evasive at exact 60-tick (0.5 s) boundary.
        const hazPending = handle.policy.evaluateHazard({
          decisionTick: tick0, profile, profileVersionId: profile.versionId,
          actor: actorDescriptor('probe-taxi', 'TAXI', 'TAXI'), vehicleSeed: 4242,
          context: ctx0Taxi, permissions,
        });
        sCheck(hazPending.status === 'DECIDED' && hazPending.primaryReason === 'HAZARD_REACTION_PENDING'
          && hazPending.action === 'WAIT' && hazPending.limits && hazPending.limits.reactionPending === true,
        'hazard before reaction delay must stay pending/no brake', {
          status: hazPending.status, action: hazPending.action, reason: hazPending.primaryReason,
        });
        const tick1 = tick0 + 60;
        const actors1 = actors0.map((actor) => ({ ...actor, tick: tick1 }));
        const hazard1 = { ...hazard0, tick: tick1, stimulusTick: tick0 - 10 };
        handle.publish({
          sessionId: 'session:local', worldEpoch: 0, tick: tick1, units: 'SI',
          actors: actors1, hazards: [hazard1],
          completeness: { ...complete, pedestrians: false, crosswalks: false, routes: false, serviceStops: false },
        });
        const ctx1 = handle.getContext('probe-taxi');
        const hazBrake = handle.policy.evaluateHazard({
          decisionTick: tick1, profile, profileVersionId: profile.versionId,
          actor: actorDescriptor('probe-taxi', 'TAXI', 'TAXI'), vehicleSeed: 4242,
          context: ctx1, permissions,
        });
        sCheck(hazBrake.status === 'DECIDED'
          && (hazBrake.action === 'EVASIVE_STEER' || hazBrake.action === 'HAZARD_BRAKE')
          && hazBrake.limits && hazBrake.limits.braking === true
          && hazBrake.limits.targetSpeedMps === 0,
        'hazard at reaction-delay boundary must brake with closed reason', {
          status: hazBrake.status, action: hazBrake.action, reason: hazBrake.primaryReason, limits: hazBrake.limits,
        });
        const hazBrakeSignature = signature(hazBrake);

        // Advanced routing over real lane alternatives.
        const routeRes = handle.policy.evaluateRouting({
          decisionTick: tick0, profile, profileVersionId: profile.versionId,
          actor: actorDescriptor('probe-taxi', 'TAXI', 'TAXI'), vehicleSeed: 4242,
          context: ctx0Taxi, permissions, routeId: 'probe-route',
        });
        const altCount = ctx0Taxi && ctx0Taxi.routing && ctx0Taxi.routing[0]
          ? ctx0Taxi.routing[0].alternatives.length : 0;
        sCheck(routeRes.status === 'DECIDED' && routeRes.primaryReason === 'ROUTE_SELECTED'
          && routeRes.limits && routeRes.limits.selectedRouteId && altCount >= 1,
        'routing context must select a real lane alternative', {
          status: routeRes.status, action: routeRes.action, reason: routeRes.primaryReason,
          refusal: routeRes.refusal, altCount,
        });
        const routeSignature = signature(routeRes);

        // Service stop dwell + occupied comfort caps.
        const tick2 = tick0 + 120;
        const actors2 = actors0.map((actor) => ({ ...actor, tick: tick2 }));
        const service2 = {
          id: 'probe-service-2', actorId: 'probe-taxi', zoneId: pickup.zoneId, tick: tick2,
          targetKind: 'PICKUP', phase: 'DWELL', distanceToAnchorM: 0.2,
          curbDistanceM: 0.5, dwellElapsedS: 3, stopConfirmed: true,
          rideStateConfirmed: true, passengerOccupied: true, speedMps: 0.1,
        };
        handle.publish({
          sessionId: 'session:local', worldEpoch: 0, tick: tick2, units: 'SI',
          actors: actors2, serviceStops: [service2],
          completeness: { ...complete, pedestrians: false, hazards: false, crosswalks: false, routes: false },
        });
        const ctx2 = handle.getContext('probe-taxi');
        const svcDepart = handle.policy.evaluateServiceStop({
          decisionTick: tick2, profile, profileVersionId: profile.versionId,
          actor: actorDescriptor('probe-taxi', 'TAXI', 'TAXI'), vehicleSeed: 4242,
          context: ctx2, zoneId: pickup.zoneId, permissions,
        });
        sCheck(svcDepart.status === 'DECIDED' && svcDepart.action === 'SERVICE_DEPART'
          && svcDepart.primaryReason === 'SERVICE_DEPARTURE_ALLOWED'
          && svcDepart.limits && svcDepart.limits.occupied
          && svcDepart.limits.occupied.effectiveAccelerationMps2 <= 2.000001
          && svcDepart.limits.occupied.accelerationCapped === true
          && svcDepart.explanation
          && svcDepart.explanation.influences.some((entry) => entry.key === 'occupied_acceleration_scale')
          && svcDepart.explanation.influences.some((entry) => entry.key === 'pickup_dwell_time'),
        'service stop must allow departure with occupied comfort caps and real influences', {
          status: svcDepart.status, action: svcDepart.action, reason: svcDepart.primaryReason,
          limits: svcDepart.limits, refusal: svcDepart.refusal,
        });
        const serviceSignature = signature(svcDepart);

        // Extended signal / yield / all-way / rolling stop at exact 120 Hz ticks.
        const tick3 = tick0 + 180;
        const actors3 = actors0.map((actor) => ({ ...actor, tick: tick3 }));
        handle.publish({
          sessionId: 'session:local', worldEpoch: 0, tick: tick3, units: 'SI',
          actors: actors3,
          completeness: { ...complete, pedestrians: false, hazards: false, crosswalks: false, routes: false, serviceStops: false },
        });
        const ctx3 = handle.getContext('probe-taxi');
        const signalObservation = {
          sourceTick: tick3, sessionId: 'session:local', worldEpoch: 0,
          vehicleId: 'probe-taxi', incarnation: 1,
          intersectionId: 'i-probe', movementId: 'm-probe', phaseStartedTick: tick3, state: 'YELLOW',
        };
        const yellowCommit = handle.policy.evaluateSignal({
          decisionTick: tick3, profile, profileVersionId: profile.versionId,
          actor: actorDescriptor('probe-taxi', 'TAXI', 'TAXI'), vehicleSeed: 4242,
          context: ctx3, permissions, speedMps: 5,
          stopLine: { id: 'line-probe', distanceToStopLineM: 5 },
          observation: signalObservation,
        });
        sCheck(yellowCommit.status === 'DECIDED' && yellowCommit.primaryReason === 'SIGNAL_YELLOW_COMMIT_TIME'
          && yellowCommit.action === 'SIGNAL_YELLOW_COMMIT',
        'yellow commit horizon must use yellow_commit_time', {
          status: yellowCommit.status, action: yellowCommit.action, reason: yellowCommit.primaryReason,
        });
        const redUnknownGap = handle.policy.evaluateSignal({
          decisionTick: tick3, profile, profileVersionId: profile.versionId,
          actor: actorDescriptor('probe-taxi', 'TAXI', 'TAXI'), vehicleSeed: 4242,
          context: ctx3, permissions, speedMps: 5, crossingGapSeconds: null,
          observation: { ...signalObservation, state: 'RED' },
        });
        sCheck(redUnknownGap.status === 'DECIDED'
          && redUnknownGap.primaryReason === 'SIGNAL_RED_RUN_GAP_UNKNOWN'
          && redUnknownGap.limits && redUnknownGap.limits.gapAccepted === false,
        'red-run crossing with unknown gap must refuse', {
          status: redUnknownGap.status, action: redUnknownGap.action, reason: redUnknownGap.primaryReason,
        });
        const allwayProfile = handle.makeProfile({ overrides: { allway_stop_patience: 0.05 } });
        const allwayInput = (decisionTick, waitingSinceTick) => ({
          decisionTick, profile: allwayProfile, profileVersionId: allwayProfile.versionId,
          actor: actorDescriptor('probe-taxi', 'TAXI', 'TAXI'), context: ctx3,
          waitingSinceTick, entryClear: true,
        });
        const allwayWait = handle.policy.evaluateAllWay(allwayInput(tick3 + 5, tick3));
        const allwayProceed = handle.policy.evaluateAllWay(allwayInput(tick3 + 6, tick3));
        sCheck(allwayWait.primaryReason === 'ALLWAY_WAIT_PATIENCE' && allwayWait.action === 'ALLWAY_WAIT'
          && allwayProceed.primaryReason === 'ALLWAY_PROCEED' && allwayProceed.action === 'ALLWAY_PROCEED',
        'all-way patience must wait at 5/6 ticks boundary then proceed at exact 120 Hz boundary', {
          wait: { reason: allwayWait.primaryReason, action: allwayWait.action, refusal: allwayWait.refusal },
          proceed: { reason: allwayProceed.primaryReason, action: allwayProceed.action, refusal: allwayProceed.refusal },
        });
        const yieldProfile = handle.makeProfile({ overrides: { yield_time_gap: 4, priority_assertiveness: 0.5 } });
        const makeYield = (targetProfile, gapSeconds) => handle.policy.evaluateYieldExtended({
          decisionTick: tick3, profile: targetProfile, profileVersionId: targetProfile.versionId,
          actor: actorDescriptor('probe-taxi', 'TAXI', 'TAXI'), context: ctx3, gapSeconds,
        });
        const yieldAccept = makeYield(yieldProfile, 4);
        const yieldRefuse = makeYield(yieldProfile, 3.5);
        const yieldInertProfile = handle.makeProfile({ overrides: { yield_time_gap: 2, priority_assertiveness: 1 } });
        const yieldInert = makeYield(yieldInertProfile, 2);
        const yieldUnknown = makeYield(yieldProfile, null);
        sCheck(yieldAccept.primaryReason === 'YIELD_GAP_PRIORITY_CLAIM' && yieldAccept.limits.requiredGapS === 4
          && yieldRefuse.primaryReason === 'YIELD_GAP_REFUSED' && yieldRefuse.action === 'YIELD_GAP_REFUSE'
          && yieldInert.primaryReason === 'YIELD_GAP_ACCEPTED' && yieldInert.limits.priorityAssertivenessInert === true
          && yieldUnknown.primaryReason === 'YIELD_GAP_UNKNOWN' && yieldUnknown.limits.gapAccepted === false,
        'extended yield must respect yield_time_gap, priority assertiveness floor/inert and unknown gap refusal');
        const rollingProfile = handle.makeProfile({
          overrides: { stop_full_probability: 0, stop_dwell_time: 1, stop_line_offset: 1, rolling_stop_speed: 4 },
        });
        const rollingStop = handle.policy.evaluateStop({
          decisionTick: tick3, authority: 'AUTO', profileVersionId: rollingProfile.versionId,
          profile: rollingProfile, vehicleSeed: 33,
          actor: { id: 'probe-taxi', incarnation: 1 }, context: ctx3, leaderStop: 'NONE',
          observation: {
            tick: tick3, opportunityId: 'opp-1', stopLineId: 'line-1',
            distanceToStopLineM: 1.5, speedMps: 2, stationaryDurationS: 0, crossed: false,
          },
        });
        sCheck(rollingStop.status === 'DECIDED' && rollingStop.primaryReason === 'ROLLING_STOP_BY_PROFILE'
          && rollingStop.action === 'ROLL_THROUGH' && rollingStop.limits.rollingStopSpeedMps === 2.5
          && rollingStop.limits.rollingStopCapped === true,
        'rolling stop speed must be capped at 2.5 m/s', {
          status: rollingStop.status, action: rollingStop.action, reason: rollingStop.primaryReason,
          limits: rollingStop.limits, refusal: rollingStop.refusal,
        });
        const signalSignature = canon({
          yellow: signature(yellowCommit), redUnknown: signature(redUnknownGap),
          allwayWait: signature(allwayWait), allwayProceed: signature(allwayProceed),
          yieldAccept: signature(yieldAccept), yieldRefuse: signature(yieldRefuse),
          yieldInert: signature(yieldInert), yieldUnknown: signature(yieldUnknown),
          rollingStop: signature(rollingStop),
        });

        // Closed refusals: stale context, wrong unit frame, hidden caller field.
        const stale = handle.policy.evaluatePedestrians({
          decisionTick: tick0 + 7, profile, profileVersionId: profile.versionId,
          actor: actorDescriptor('probe-taxi', 'TAXI', 'TAXI'), vehicleSeed: 4242,
          context: ctx0Taxi, permissions,
        });
        sCheck(stale.status === 'REFUSED' && stale.refusal && stale.refusal.code === 'STALE_CONTEXT',
          'stale context must be refused closed', { status: stale.status, refusal: stale.refusal });
        let wrongUnitCode = null;
        try {
          handle.publish({
            ...frame0, tick: tick3 + 1, units: 'IMPERIAL',
            actors: actors3.map((actor) => ({ ...actor, tick: tick3 + 1 })),
          });
        } catch (error) { wrongUnitCode = error.code; }
        sCheck(wrongUnitCode === 'UNITS_UNSUPPORTED', 'wrong unit frame must be rejected closed', { wrongUnitCode });
        const hidden = handle.policy.evaluateHazard({
          decisionTick: tick0, profile, profileVersionId: profile.versionId,
          actor: actorDescriptor('probe-taxi', 'TAXI', 'TAXI'), vehicleSeed: 4242,
          context: ctx0Taxi, permissions, score: 999,
        });
        sCheck(hidden.status === 'REFUSED' && hidden.refusal && hidden.refusal.code === 'UNKNOWN_FIELD',
          'hidden caller score field must be refused closed', { status: hidden.status, refusal: hidden.refusal });

        // 120 consecutive fixed-tick publishes/evaluations: deterministic
        // timeline digest + real observed query timing.
        const lightBase = tick0 + 240;
        const tickCount = 120;
        const signatures = [];
        const tickTimes = [];
        const timelineSignature = (res) => canon({
          action: res.action,
          state: res.state,
          primaryReason: res.primaryReason,
          reasons: res.reasons,
          limits: res.limits,
          appliedParameters: res.appliedParameters,
          facts: res.facts,
          influences: res.explanation ? res.explanation.influences : null,
          behaviorState: res.explanation && res.explanation.behavior ? res.explanation.behavior.state : null,
          behaviorReason: res.explanation && res.explanation.behavior ? res.explanation.behavior.reason : null,
        });
        let allDecided = true;
        for (let index = 0; index < tickCount; index += 1) {
          const tick = lightBase + index;
          const frame = {
            sessionId: 'session:local', worldEpoch: 0, tick, units: 'SI',
            actors: actors0.map((actor) => ({ ...actor, tick })),
            pedestrians: [{ ...pedestrian0, tick }],
            hazards: [], crosswalks: [{ ...crosswalk0, tick }],
            routes: [], serviceStops: [],
            completeness: {
              actors: true, pedestrians: true, hazards: false,
              crosswalks: true, routes: false, serviceStops: false,
            },
          };
          const started = performance.now();
          handle.publish(frame);
          const context = handle.getContext('probe-taxi');
          const result = handle.policy.evaluatePedestrians({
            decisionTick: tick, profile, profileVersionId: profile.versionId,
            actor: actorDescriptor('probe-taxi', 'TAXI', 'TAXI'), vehicleSeed: 4242,
            context, permissions,
          });
          tickTimes.push(performance.now() - started);
          if (result.status !== 'DECIDED') allDecided = false;
          signatures.push(timelineSignature(result));
        }
        const timelineDigest = rel.fnv(signatures.join('|'));
        const uniqueTimelineSignatures = new Set(signatures).size;
        sCheck(allDecided, 'all 120 consecutive 120 Hz tick evaluations must be DECIDED');
        sCheck(uniqueTimelineSignatures === 1, 'repeated consecutive tick decisions must be identical', { uniqueTimelineSignatures });
        // Repeated query timing on one fresh published context (500 calls).
        const lastTick = lightBase + tickCount - 1;
        const lastContext = handle.getContext('probe-taxi');
        const queryTimes = [];
        let querySignature = null;
        let queryStable = true;
        for (let index = 0; index < 500; index += 1) {
          const started = performance.now();
          const result = handle.policy.evaluatePedestrians({
            decisionTick: lastTick, profile, profileVersionId: profile.versionId,
            actor: actorDescriptor('probe-taxi', 'TAXI', 'TAXI'), vehicleSeed: 4242,
            context: lastContext, permissions,
          });
          queryTimes.push(performance.now() - started);
          const sig = signature(result);
          if (querySignature === null) querySignature = sig;
          else if (sig !== querySignature) queryStable = false;
        }
        sCheck(queryStable, 'repeated V2 context decision queries must be deterministic');

        scenario.data = {
          pedestrians: { byKind: pedByKind, sharedPolicy: pedSharedPolicy },
          hazard: {
            pending: { reason: hazPending.primaryReason, action: hazPending.action },
            brake: { reason: hazBrake.primaryReason, action: hazBrake.action, targetSpeedMps: hazBrake.limits.targetSpeedMps },
          },
          routing: { action: routeRes.action, reason: routeRes.primaryReason, alternatives: altCount },
          service: {
            action: svcDepart.action, reason: svcDepart.primaryReason,
            occupiedAccelerationMps2: svcDepart.limits && svcDepart.limits.occupied
              ? svcDepart.limits.occupied.effectiveAccelerationMps2 : null,
          },
          signal: {
            yellow: yellowCommit.primaryReason,
            redUnknownGap: redUnknownGap.primaryReason,
            allwayWait: allwayWait.primaryReason,
            allwayProceed: allwayProceed.primaryReason,
            yieldAccept: yieldAccept.primaryReason,
            rollingStop: rollingStop.primaryReason,
            rollingStopSpeedMps: rollingStop.limits.rollingStopSpeedMps,
          },
          refusals: { stale: stale.refusal.code, wrongUnit: wrongUnitCode, hidden: hidden.refusal.code },
          cameraIndependent,
          ticks: {
            count: tickCount,
            startTick: lightBase,
            endTick: lastTick,
            allDecided,
            uniqueSignatures: uniqueTimelineSignatures,
            timelineDigest,
          },
          decisionDigest: rel.fnv(canon({
            pedTaxiSignature, hazBrakeSignature, routeSignature, serviceSignature, signalSignature,
            stale: stale.refusal.code, hidden: hidden.refusal.code,
          })),
          timings: options.timing ? {
            consecutiveTicks: rel.timingStats(tickTimes),
            repeatedQueries: rel.timingStats(queryTimes),
          } : null,
          stats: {
            indexFrames: handle.stats ? handle.stats().index.frameCounts : null,
            storedDecisions: handle.policy.stats().storedDecisions,
            maxStoredDecisions: handle.policy.stats().maxStoredDecisions,
            counters: handle.policy.stats().counters,
          },
        };
        return scenario;
      };

      const liveScenario = runScenario(sim.v2Contexts, { cameraCheck: true, timing: true });
      for (const failure of liveScenario.failures) out.failures.push('live: ' + failure);
      const freshZones = serviceZonesMod.createServiceZones();
      const freshIndex = v2ContextsMod.createV2ContextIndex({
        serviceZones: freshZones,
        sessionId: 'session:local',
        worldEpoch: 0,
      });
      const freshPolicy = v2ContextsMod.createV2ContextPolicy({ sessionId: 'session:local', worldEpoch: 0 });
      const freshHandle = {
        publish: (frame) => freshIndex.publish(frame),
        getContext: (actorId, options) => freshIndex.getContext(actorId, options),
        policy: freshPolicy,
        makeProfile: (options) => v2ContextsMod.makeV2ContextProfile(options),
        serviceZones: () => freshIndex.listServiceZones(),
        stats: () => ({ index: freshIndex.stats(), policy: freshPolicy.stats() }),
      };
      const freshScenario = runScenario(freshHandle, { cameraCheck: false, timing: false });
      for (const failure of freshScenario.failures) out.failures.push('fresh: ' + failure);
      const freshRunMatches = liveScenario.data.decisionDigest === freshScenario.data.decisionDigest
        && liveScenario.data.ticks.timelineDigest === freshScenario.data.ticks.timelineDigest;
      check(freshRunMatches, 'fresh independent module run must match live V2 context decisions/timeline digests', {
        liveDecision: liveScenario.data.decisionDigest,
        freshDecision: freshScenario.data.decisionDigest,
        liveTimeline: liveScenario.data.ticks.timelineDigest,
        freshTimeline: freshScenario.data.ticks.timelineDigest,
      });
      out.data.scenario = liveScenario.data;
      out.data.freshRun = {
        decisionDigest: freshScenario.data.decisionDigest,
        timelineDigest: freshScenario.data.ticks.timelineDigest,
        matchesLive: freshRunMatches,
      };
      out.data.caps = caps;
      out.data.grouping = grouping;
      out.data.coveredCompileBad = coveredCompileBad.length;
      out.data.unconsumedBad = unconsumedBad.length;
      out.data.limits = {
        maxActors: v2ContextsMod.V2_CONTEXTS_LIMITS.maxActors,
        maxPedestrians: v2ContextsMod.V2_CONTEXTS_LIMITS.maxPedestrians,
        maxHazards: v2ContextsMod.V2_CONTEXTS_LIMITS.maxHazards,
        maxCrosswalks: v2ContextsMod.V2_CONTEXTS_LIMITS.maxCrosswalks,
        maxRoutes: v2ContextsMod.V2_CONTEXTS_LIMITS.maxRoutes,
        maxRouteAlternatives: v2ContextsMod.V2_CONTEXTS_LIMITS.maxRouteAlternatives,
        maxRouteExpansions: v2ContextsMod.V2_CONTEXTS_LIMITS.maxRouteExpansions,
        maxServiceStops: v2ContextsMod.V2_CONTEXTS_LIMITS.maxServiceStops,
        maxStoredDecisions: v2ContextsMod.V2_CONTEXTS_LIMITS.maxStoredDecisions,
        maxContextAgeTicks: v2ContextsMod.V2_CONTEXTS_LIMITS.maxContextAgeTicks,
      };
      out.data.policyStats = sim.v2Contexts.stats();

      const afterDigest = rel.v1Digest();
      const v1StateUnchanged = beforeDigest === afterDigest && tickBefore === sim.data().tick;
      check(v1StateUnchanged, 'V2 356 context operations must not alter V1 XP/progress/unlocks/vehicles/tick', {
        beforeDigest, afterDigest, tickBefore, tickAfter: sim.data().tick,
      });
      out.data.v1State = { beforeDigest, afterDigest, unchanged: v1StateUnchanged };
      return out;
    })()`);
    for (const failure of v2ContextsResult.failures) failures.push(failure);

    // 6. V2 357 pure module checks: composed 27-template catalog, validation,
    // pure evaluators, refusals, coverage report, determinism/timing.
    const v2ChallengesPure = await evaluate(`(async () => {
      const rel = window.__relV2;
      const canon = rel.canon;
      const sim = window.sim;
      const out = { failures: [], checks: {}, data: {} };
      const check = (condition, message, detail) => {
        if (!condition) out.failures.push(detail ? message + ': ' + JSON.stringify(detail) : message);
      };
      const chV2 = await import('/src/sim/challenges-v2.js');
      const ch = await import('/src/sim/challenges.js');
      const dirMod = await import('/src/sim/challenge-director.js');
      const paramsV2 = await import('/src/sim/parameters-v2.js');
      const policyKeys = await import('/src/sim/autonomy/v2-policy-keys.js');
      const panelMod = await import('/src/ui/missions-panel.js');
      const progressMod = await import('/src/sim/progress.js');
      const beforeDigest = rel.v1Digest();
      const tickBefore = sim.data().tick;
      const clone = (value) => JSON.parse(JSON.stringify(value));

      // Composed catalog: 12 V1 + 15 V2 = 27 unique templates, V1 preserved.
      const v1 = ch.V1_CHALLENGE_CATALOG;
      const v2Cat = chV2.V2_CHALLENGE_CATALOG;
      const composed = chV2.COMPOSED_CHALLENGE_CATALOG;
      check(v1.count === 12 && v2Cat.count === 15 && composed.count === 27,
        'composed catalog must be 12 V1 + 15 V2 = 27 templates', { v1: v1.count, v2: v2Cat.count, composed: composed.count });
      check(v2Cat.catalogId === 'challenge-catalog-v2'
        && composed.catalogId === 'challenge-catalog-composed-v1',
      'composed catalog IDs must be challenge-catalog-v2 / challenge-catalog-composed-v1');
      const templates = composed.templates;
      const templateIds = templates.map((template) => template.templateId);
      const v1Ids = templateIds.filter((id) => !id.startsWith('challenge-v2-'));
      const v2Ids = templateIds.filter((id) => id.startsWith('challenge-v2-'));
      check(new Set(templateIds).size === 27 && v1Ids.length === 12 && v2Ids.length === 15,
        'composed catalog must have 27 unique IDs (12 V1 + 15 V2)', { unique: new Set(templateIds).size, v1: v1Ids.length, v2: v2Ids.length });
      const uniqueTitles = new Set(templates.map((template) => template.title.trim().toLowerCase())).size;
      const uniqueSignatures = new Set(templates.map((template) => template.objectiveSignature)).size;
      const dialogueKeysAll = templates.flatMap((template) => (
        ['offer', 'progress', 'success', 'failure'].map((line) => template.dialogueKeys[line].key)
      ));
      const uniqueDialogueKeys = new Set(dialogueKeysAll).size;
      check(uniqueTitles === 27 && uniqueSignatures === 27 && uniqueDialogueKeys === 108,
        'composed catalog must have zero title/signature/dialogue-key collisions', {
          uniqueTitles, uniqueSignatures, uniqueDialogueKeys,
        });
      check(composed.families.length === 11 && new Set(composed.families).size === 11,
        'composed catalog must expose 11 families', composed.families);
      const v1CanonicalPreserved = v1.templates.every((v1Template) => {
        const composedTemplate = composed.template(v1Template.templateId);
        return composedTemplate && canon(composedTemplate) === canon(v1Template);
      });
      check(v1CanonicalPreserved, 'every V1 template must be preserved byte-for-byte in composed catalog');
      const v1RewardRecordKeys = v1.templates.map((v1Template) => ({
        templateId: v1Template.templateId,
        family: v1Template.family,
        rewardKey: dirMod.challengeRewardId(v1Template.family, '2026-12-17'),
        recordKey: dirMod.challengeRecordKey(v1Template.templateId, v1Template.version),
        composedVersion: composed.template(v1Template.templateId).version,
        composedFamily: composed.template(v1Template.templateId).family,
        xpEligible: composed.template(v1Template.templateId).rewardPolicy.xpEligible,
        originalXpEligible: v1Template.rewardPolicy.xpEligible,
      }));
      check(v1RewardRecordKeys.every((entry) => (
        entry.rewardKey === 'challenge-reward(' + entry.family + ',2026-12-17)'
        && entry.recordKey === entry.templateId + '@v' + entry.composedVersion
        && entry.composedVersion === v1.templates.find((template) => template.templateId === entry.templateId).version
        && entry.xpEligible === entry.originalXpEligible
      )), 'V1 reward and record identities must be preserved');

      // 15 V2 templates validate with real catalog units/ranges/defaults.
      const coveredKeys = chV2.V2_CHALLENGE_COVERED_KEYS;
      const coveredSet = new Set(coveredKeys);
      const templateKeys = new Set();
      const v2Validation = [];
      for (const template of v2Cat.templates) {
        const validated = chV2.validateChallengeTemplate(template);
        const definition = paramsV2.getParameterV2(template.criteria.thresholdKey);
        const key = template.criteria.thresholdKey;
        templateKeys.add(key);
        const fact = {
          templateId: template.templateId,
          family: template.family,
          key,
          ok: validated.ok,
          unit: template.criteria.thresholdUnit,
          default: template.criteria.thresholdDefault,
          definitionUnit: definition ? definition.unit : null,
          definitionDefault: definition ? definition.default : null,
          realKey: policyKeys.isV2ContextPolicyKey(key) && paramsV2.isV2ReservedKey(key),
          rangeInside: Boolean(definition
            && template.parameterRanges.threshold.min >= definition.min
            && template.parameterRanges.threshold.max <= definition.max
            && template.parameterRanges.threshold.min <= template.criteria.thresholdDefault
            && template.criteria.thresholdDefault <= template.parameterRanges.threshold.max),
          prerequisite: template.prerequisites.includes('PARAMETER_KEY:' + key),
          noWalkingCapability: template.prerequisites
            .filter((entry) => entry.startsWith('CAPABILITY:'))
            .every((entry) => !/walk|pedestrian|v3/i.test(entry.slice('CAPABILITY:'.length))),
          capabilityValid: template.prerequisites
            .filter((entry) => entry.startsWith('CAPABILITY:'))
            .every((entry) => /^CAPABILITY:/.test(entry)),
        };
        v2Validation.push(fact);
        check(validated.ok === true && fact.realKey && fact.definitionUnit === fact.unit
          && fact.definitionDefault === fact.default && fact.rangeInside
          && fact.prerequisite && fact.noWalkingCapability && fact.capabilityValid,
        'V2 template must validate with real key/unit/range/default and no walking/V3 capability: ' + template.templateId, fact);
      }
      check(templateKeys.size === 15, '15 V2 templates must reference 15 distinct R keys');
      check(v2Cat.families.length === 5
        && ['pedestrians', 'routing', 'signals', 'hazards', 'service'].every((family) => v2Cat.families.includes(family)),
      'V2 catalog must cover five families', v2Cat.families);

      // Closed template refusals: wrong unit, unknown/uncovered/V1 key, walking capability, caller fields.
      const baseTemplate = chV2.V2_CHALLENGE_TEMPLATES[0];
      const baseCloned = clone(baseTemplate);
      const wrongUnitTemplate = clone(baseTemplate);
      wrongUnitTemplate.criteria.thresholdUnit = 'km/h';
      const wrongUnitValidation = chV2.validateChallengeTemplate(wrongUnitTemplate);
      check(wrongUnitValidation.ok === false && wrongUnitValidation.reason === 'UNIT_MISMATCH',
        'wire-unit V2 template must be refused UNIT_MISMATCH', wrongUnitValidation);
      const unknownKeyTemplate = clone(baseTemplate);
      unknownKeyTemplate.criteria.thresholdKey = 'not_a_real_key_' + 'x'.repeat(4);
      const unknownKeyValidation = chV2.validateChallengeTemplate(unknownKeyTemplate);
      check(unknownKeyValidation.ok === false && unknownKeyValidation.reason === 'UNKNOWN_PARAMETER_KEY',
        'unknown-key V2 template must be refused UNKNOWN_PARAMETER_KEY', unknownKeyValidation);
      const uncoveredKeyTemplate = clone(baseTemplate);
      uncoveredKeyTemplate.criteria.thresholdKey = 'speed_delta_arterial';
      const uncoveredKeyValidation = chV2.validateChallengeTemplate(uncoveredKeyTemplate);
      check(uncoveredKeyValidation.ok === false && uncoveredKeyValidation.reason === 'UNSUPPORTED_PARAMETER_KEY',
        'uncovered R key template must be refused UNSUPPORTED_PARAMETER_KEY', uncoveredKeyValidation);
      const v1KeyTemplate = clone(baseTemplate);
      v1KeyTemplate.criteria.thresholdKey = 'following_time_headway';
      const v1KeyValidation = chV2.validateChallengeTemplate(v1KeyTemplate);
      check(v1KeyValidation.ok === false && v1KeyValidation.reason === 'UNSUPPORTED_PARAMETER_KEY',
        'V1 key template must be refused UNSUPPORTED_PARAMETER_KEY', v1KeyValidation);
      const walkingTemplate = clone(baseTemplate);
      walkingTemplate.prerequisites.push('CAPABILITY:WALKING');
      const walkingValidation = chV2.validateChallengeTemplate(walkingTemplate);
      check(walkingValidation.ok === false && walkingValidation.reason === 'FORBIDDEN_CAPABILITY',
        'walking/V3 capability template must be refused FORBIDDEN_CAPABILITY', walkingValidation);

      // Plans, positive/negative pure observations, evaluator refusals.
      const zones = [
        { zoneId: 'zone-service-1', zoneType: 'SERVICE', kind: 'PICKUP', accessible: true },
        { zoneId: 'zone-service-2', zoneType: 'SERVICE', kind: 'DROPOFF', accessible: true },
      ];
      const SEED = 20261217;
      const planFor = (templateId) => chV2.planChallengeAttempt(templateId, SEED, {
        startTick: 1000,
        zones: clone(zones),
        catalog: composed,
      });
      const positiveObs = (template, plan) => {
        const key = template.criteria.thresholdKey;
        const v = plan.thresholds.thresholdValue;
        const zoneId = plan.zones[0].zoneId;
        return Array.from({ length: plan.target }, (_, index) => {
          const common = { tick: plan.startTick + 10 + index * 5, zoneId };
          switch (key) {
            case 'pedestrian_clearance':
              return { kind: 'PEDESTRIAN_INTERACTION', ...common, pedestrianId: 'ped-' + index, clearanceM: v + 0.5, speedMps: 2, yieldObserved: true };
            case 'crosswalk_approach_speed':
              return { kind: 'PEDESTRIAN_INTERACTION', ...common, pedestrianId: 'ped-' + index, clearanceM: 2, speedMps: Math.max(0, v - 0.5), yieldObserved: true };
            case 'pedestrian_yield_probability':
              return { kind: 'PEDESTRIAN_INTERACTION', ...common, pedestrianId: 'ped-' + index, clearanceM: 2, speedMps: 2, yieldObserved: true };
            case 'hazard_reaction_delay':
              return { kind: 'HAZARD_SAMPLE', ...common, hazardId: 'haz-' + index, reactionDelayS: Math.max(0, v - 0.1), clearanceM: 2, brakeIntensity: 1 };
            case 'obstacle_clearance':
              return { kind: 'HAZARD_SAMPLE', ...common, hazardId: 'haz-' + index, reactionDelayS: 0.2, clearanceM: v + 0.3, brakeIntensity: 1 };
            case 'emergency_brake_intensity':
              return { kind: 'HAZARD_SAMPLE', ...common, hazardId: 'haz-' + index, reactionDelayS: 0.2, clearanceM: 2, brakeIntensity: Math.min(1, v + 0.1) };
            case 'reroute_patience':
              return { kind: 'ROUTE_SAMPLE', ...common, routeId: 'route-' + index, phase: 'REROUTE', waitS: Math.max(0, v - 1), durationS: 1, turnCount: 1, travelTimeS: 1 };
            case 'reverse_recovery_duration':
              return { kind: 'ROUTE_SAMPLE', ...common, routeId: 'route-' + index, phase: 'RECOVERY', waitS: 0, durationS: Math.max(0, v - 0.1), turnCount: 1, travelTimeS: 1 };
            case 'route_turn_penalty':
              return { kind: 'ROUTE_SAMPLE', ...common, routeId: 'route-' + index, phase: 'ROUTE', waitS: 0, durationS: 1, turnCount: 2, travelTimeS: v * 0.8 };
            case 'yellow_stop_probability':
              return { kind: 'SIGNAL_SAMPLE', ...common, signalId: 'sig-' + index, state: 'YELLOW', stopped: true, launchAccelerationMps2: 1, waitS: 1 };
            case 'green_launch_acceleration':
              return { kind: 'SIGNAL_SAMPLE', ...common, signalId: 'sig-' + index, state: 'GREEN', stopped: false, launchAccelerationMps2: Math.max(0, v - 0.2), waitS: 1 };
            case 'allway_stop_patience':
              return { kind: 'SIGNAL_SAMPLE', ...common, signalId: 'sig-' + index, state: 'ALLWAY_STOP', stopped: true, launchAccelerationMps2: 0, waitS: v + 0.5 };
            case 'pickup_approach_speed':
              return { kind: 'SERVICE_STOP_SAMPLE', ...common, stopId: 'stop-' + index, phase: 'APPROACH', speedMps: Math.max(0, v - 0.5), dwellS: 0, accelScale: 0.85 };
            case 'pickup_dwell_time':
              return { kind: 'SERVICE_STOP_SAMPLE', ...common, stopId: 'stop-' + index, phase: 'DWELL', speedMps: 0, dwellS: v + 0.5, accelScale: 0.85 };
            case 'occupied_acceleration_scale':
              return { kind: 'SERVICE_STOP_SAMPLE', ...common, stopId: 'stop-' + index, phase: 'DEPART', speedMps: 1, dwellS: 0, accelScale: Math.max(0, v * 0.8) };
            default:
              throw new Error('no positive observation builder for ' + key);
          }
        });
      };
      const negativeObs = (template, plan) => {
        const key = template.criteria.thresholdKey;
        const v = plan.thresholds.thresholdValue;
        const zoneId = plan.zones[0].zoneId;
        const tick = plan.startTick + 10;
        const positive = positiveObs(template, plan);
        if (key === 'pedestrian_yield_probability') return positive.map((fact) => ({ ...fact, yieldObserved: false }));
        if (key === 'yellow_stop_probability') return positive.map((fact) => ({ ...fact, stopped: false }));
        const first = positive[0];
        switch (key) {
          case 'pedestrian_clearance': return [{ ...first, clearanceM: Math.max(0, v - 0.5) }];
          case 'crosswalk_approach_speed': return [{ ...first, speedMps: v + 1 }];
          case 'hazard_reaction_delay': return [{ ...first, reactionDelayS: v + 0.5 }];
          case 'obstacle_clearance': return [{ ...first, clearanceM: Math.max(0, v - 0.4) }];
          case 'emergency_brake_intensity': return [{ ...first, brakeIntensity: Math.max(0, v - 0.2) }];
          case 'reroute_patience': return [{ ...first, waitS: v + 5 }];
          case 'reverse_recovery_duration': return [{ ...first, durationS: v + 1 }];
          case 'route_turn_penalty': return [{ ...first, turnCount: 1, travelTimeS: v * 3 }];
          case 'green_launch_acceleration': return [{ ...first, launchAccelerationMps2: v + 0.5 }];
          case 'allway_stop_patience': return [{ ...first, waitS: Math.max(0, v - 0.5) }];
          case 'pickup_approach_speed': return [{ ...first, speedMps: v + 1 }];
          case 'pickup_dwell_time': return [{ ...first, dwellS: Math.max(0, v - 0.5) }];
          case 'occupied_acceleration_scale': return [{ ...first, accelScale: v + 0.2 }];
          default: throw new Error('no negative observation builder for ' + key);
        }
      };

      const evaluatorFacts = [];
      let positiveAllCompleted = true;
      let negativeAllFailed = true;
      let incompleteAllIncomplete = true;
      let deadlineAllFailed = true;
      let orderIndependentAll = true;
      const planKeys = [];
      for (const template of chV2.V2_CHALLENGE_TEMPLATES) {
        const plan = planFor(template.templateId);
        const planCheck = chV2.validateChallengePlan(plan);
        planKeys.push({
          templateId: template.templateId,
          valid: planCheck.ok,
          key: plan.thresholds.thresholdKey,
          unit: plan.thresholds.thresholdUnit,
          target: plan.target,
          startTick: plan.startTick,
          deadlineTick: plan.deadlineTick,
        });
        check(planCheck.ok === true, 'V2 challenge plan must validate: ' + template.templateId, planCheck);
        const positive = positiveObs(template, plan);
        const completed = chV2.evaluateChallenge(plan, positive);
        const reversed = chV2.evaluateChallenge(plan, positive.slice().reverse());
        const failed = chV2.evaluateChallenge(plan, negativeObs(template, plan));
        const incomplete = chV2.evaluateChallenge(plan, []);
        const expired = chV2.evaluateChallenge(plan, [{ kind: 'DEADLINE_EXPIRED', tick: plan.deadlineTick }]);
        const posOk = completed.status === 'COMPLETED' && completed.reason === 'COMPLETED'
          && completed.progress === 1 && completed.measuredValue === plan.target
          && completed.xpEligible === true
          && completed.details && completed.details.thresholdKey === template.criteria.thresholdKey
          && completed.details.thresholdUnit === template.criteria.thresholdUnit
          && completed.details.thresholdValue === plan.thresholds.thresholdValue
          && /^[0-9a-f]{16}$/.test(completed.fingerprint);
        if (!posOk) positiveAllCompleted = false;
        check(posOk, 'V2 positive observations must complete template: ' + template.templateId, {
          status: completed.status, reason: completed.reason, progress: completed.progress,
          measured: completed.measuredValue, target: plan.target,
        });
        const negOk = failed.status === 'FAILED' && typeof failed.reason === 'string'
          && failed.reason.length > 0 && failed.measuredValue < plan.target
          && Array.isArray(failed.explanations) && failed.explanations.length >= 1;
        if (!negOk) negativeAllFailed = false;
        check(negOk, 'V2 negative observations must fail template: ' + template.templateId, {
          status: failed.status, reason: failed.reason, measured: failed.measuredValue, target: plan.target,
        });
        const incompleteOk = incomplete.status === 'INCOMPLETE' && incomplete.progress === 0;
        if (!incompleteOk) incompleteAllIncomplete = false;
        const expiredOk = expired.status === 'FAILED' && expired.reason === 'DEADLINE_EXPIRED';
        if (!expiredOk) deadlineAllFailed = false;
        const orderOk = canon(reversed) === canon(completed);
        if (!orderOk) orderIndependentAll = false;
        check(incompleteOk && expiredOk && orderOk,
          'V2 evaluator must report INCOMPLETE/DEADLINE_EXPIRED and be order-independent: ' + template.templateId, {
            incomplete: incomplete.status, expired: expired.reason, order: orderOk,
          });
        evaluatorFacts.push({
          templateId: template.templateId,
          key: template.criteria.thresholdKey,
          unit: template.criteria.thresholdUnit,
          positive: completed.status,
          negativeStatus: failed.status,
          negativeReason: failed.reason,
          fingerprint: completed.fingerprint,
        });
      }
      check(positiveAllCompleted && negativeAllFailed && incompleteAllIncomplete
        && deadlineAllFailed && orderIndependentAll,
      'all 15 V2 evaluators must complete/fail/incomplete/expire deterministically and order-independently');

      // Caller score / yield fields refused closed.
      const firstTemplate = chV2.V2_CHALLENGE_TEMPLATES[0];
      const firstPlan = planFor(firstTemplate.templateId);
      const firstPositive = positiveObs(firstTemplate, firstPlan)[0];
      const callerScore = ch.validateChallengeObservation({ ...firstPositive, score: 10 });
      const callerYield = ch.validateChallengeObservation({ ...firstPositive, yielded: true });
      check(callerScore.ok === false && callerScore.reason === 'CALLER_SCORE_FIELD',
        'caller score field must be refused CALLER_SCORE_FIELD', callerScore);
      check(callerYield.ok === false && callerYield.reason === 'CALLER_SCORE_FIELD',
        'caller yield field must be refused CALLER_SCORE_FIELD', callerYield);
      const excludedScore = chV2.evaluateChallenge(firstPlan, [{ ...firstPositive, score: 10 }]);
      check(excludedScore.status === 'EXCLUDED' && excludedScore.reason === 'CALLER_SCORE_FIELD',
        'evaluator must exclude caller-supplied score', { status: excludedScore.status, reason: excludedScore.reason });
      const wrongUnitPlan = clone(firstPlan);
      wrongUnitPlan.thresholds.thresholdUnit = 'km/h';
      const wrongUnitPlanVerdict = chV2.evaluateChallenge(wrongUnitPlan, []);
      check(wrongUnitPlanVerdict.status === 'EXCLUDED' && wrongUnitPlanVerdict.reason === 'INVALID_PLAN',
        'wrong-unit plan must be excluded INVALID_PLAN', wrongUnitPlanVerdict);

      // Explicit 15 covered / 41 not-yet-covered coverage report across 56 R keys.
      const coverage = chV2.V2_CHALLENGE_KEY_COVERAGE;
      const coverageValidated = chV2.validateV2ChallengeCoverage();
      check(coverageValidated.ok === true, 'V2 challenge key coverage report must validate', coverageValidated);
      check(coverage.totalReservedKeys === 56 && coverage.coveredCount === 15 && coverage.uncoveredCount === 41
        && coverage.entries.length === 56 && coverage.coveredKeys.length === 15 && coverage.uncoveredKeys.length === 41,
      'coverage report must explicitly list all 56 R keys as 15 covered / 41 uncovered', {
        total: coverage.totalReservedKeys, covered: coverage.coveredCount, uncovered: coverage.uncoveredCount,
        entries: coverage.entries.length,
      });
      const coverageCoveredSet = new Set(coverage.coveredKeys);
      const coverageUncoveredSet = new Set(coverage.uncoveredKeys);
      const coverageKeysOk = paramsV2.V2_RESERVED_PARAMETER_KEYS.every((key) => (
        coverageCoveredSet.has(key) || coverageUncoveredSet.has(key)
      )) && coverage.coveredKeys.every((key) => coveredSet.has(key) && templateKeys.has(key))
        && coverage.uncoveredKeys.every((key) => !coveredSet.has(key));
      check(coverageKeysOk, 'coverage covered/uncovered sets must partition all 56 R keys and match templates');
      check(coverage.contextPolicyKeyCount === 32
        && coverage.coveredContextPolicyKeys.length === 15
        && coverage.uncoveredContextPolicyKeys.length === 17
        && coverage.unconsumedContextPolicyKeys.length === 24,
      'coverage must report 15 covered + 17 uncovered of 32 context keys and 24 unconsumed', {
        context: coverage.contextPolicyKeyCount,
        coveredContext: coverage.coveredContextPolicyKeys.length,
        uncoveredContext: coverage.uncoveredContextPolicyKeys.length,
        unconsumed: coverage.unconsumedContextPolicyKeys.length,
      });
      check(coverage.coveredKeys.every((key) => !coverage.unconsumedContextPolicyKeys.includes(key)),
        'no unconsumed R key may be claimed challenge-covered');
      // Recompute entry truth using template map (avoid relying on internal map).
      const templateByKey = new Map(chV2.V2_CHALLENGE_TEMPLATES.map((template) => [template.criteria.thresholdKey, template]));
      const coverageEntriesTruth = coverage.entries.every((entry) => {
        const definition = paramsV2.getParameterV2(entry.key);
        const baseOk = entry.unit === definition.unit && entry.min === definition.min
          && entry.max === definition.max && entry.default === paramsV2.V2_PARAMETER_DEFAULTS[entry.key]
          && paramsV2.isV2ParameterImplemented(entry.key) === false;
        if (!baseOk) return false;
        const template = templateByKey.get(entry.key) || null;
        if (template) {
          return entry.covered === true && entry.status === 'CHALLENGE_COVERED'
            && entry.reason === 'COVERED_BY_V2_CHALLENGE_TEMPLATE'
            && entry.templateId === template.templateId
            && entry.family === template.family
            && entry.evaluatorId === template.evaluatorId
            && entry.thresholdRange && entry.thresholdRange.min === template.parameterRanges.threshold.min
            && entry.thresholdRange.max === template.parameterRanges.threshold.max;
        }
        return entry.covered === false && entry.status === 'NOT_YET_COVERED'
          && entry.reason === 'NO_V2_CHALLENGE_TEMPLATE' && entry.templateId === null;
      });
      check(coverageEntriesTruth, 'coverage entries must honestly list 15 covered templates and 41 not-yet-covered keys');
      const coverageForChecks = {
        covered: chV2.getV2ChallengeKeyCoverage('pedestrian_clearance'),
        uncovered: chV2.getV2ChallengeKeyCoverage('route_time_weight'),
        unknown: chV2.getV2ChallengeKeyCoverage('not_a_key'),
      };
      check(coverageForChecks.covered && coverageForChecks.covered.covered === true
        && coverageForChecks.uncovered && coverageForChecks.uncovered.covered === false
        && coverageForChecks.unknown === null,
      'coverage lookup must truthfully report covered/uncovered/unknown keys');

      // Determinism + timing across repeated runs of all 15 templates.
      const runAll = () => chV2.V2_CHALLENGE_TEMPLATES.map((template) => {
        const plan = planFor(template.templateId);
        const positive = positiveObs(template, plan);
        const completed = chV2.evaluateChallenge(plan, positive);
        const failed = chV2.evaluateChallenge(plan, negativeObs(template, plan));
        return {
          templateId: template.templateId,
          planDigest: plan.planDigest,
          thresholdKey: plan.thresholds.thresholdKey,
          thresholdUnit: plan.thresholds.thresholdUnit,
          thresholdValue: plan.thresholds.thresholdValue,
          target: plan.target,
          positive: { status: completed.status, reason: completed.reason, progress: completed.progress, fingerprint: completed.fingerprint, explanations: completed.explanations },
          negative: { status: failed.status, reason: failed.reason, measured: failed.measuredValue, fingerprint: failed.fingerprint },
        };
      });
      const iterations = 8;
      const iterationDigests = [];
      const roundTimes = [];
      let firstCanonical = null;
      let repeatedStable = true;
      for (let round = 0; round < iterations; round += 1) {
        const started = performance.now();
        const current = runAll();
        roundTimes.push(performance.now() - started);
        const text = canon(current);
        if (firstCanonical === null) firstCanonical = text;
        else if (text !== firstCanonical) repeatedStable = false;
        iterationDigests.push(rel.fnv(text));
      }
      check(repeatedStable, 'repeated V2 challenge plan/evaluate runs must be deterministic', iterationDigests);
      const timing = rel.timingStats(roundTimes);

      out.data.catalog = {
        version: chV2.V2_CHALLENGES_VERSION,
        v1Count: v1.count,
        v2Count: v2Cat.count,
        composedCount: composed.count,
        composedCatalogId: composed.catalogId,
        uniqueIds: new Set(templateIds).size,
        families: composed.families,
        v1CanonicalPreserved,
        v2TemplatesValid: v2Validation.every((entry) => entry.ok === true),
        v2Validation: v2Validation.map((entry) => ({
          templateId: entry.templateId, family: entry.family, key: entry.key,
          unit: entry.unit, default: entry.default, ok: entry.ok,
        })),
        v1RewardRecordKeys: v1RewardRecordKeys.length,
        v1RewardRecordKeysPreserved: v1RewardRecordKeys.every((entry) => (
          entry.rewardKey === 'challenge-reward(' + entry.family + ',2026-12-17)'
          && entry.recordKey === entry.templateId + '@v' + entry.composedVersion
          && entry.xpEligible === entry.originalXpEligible
        )),
        v1XpEligibleCount: v1RewardRecordKeys.filter((entry) => entry.xpEligible === true).length,
        v1ChaosOnlyNoXp: v1RewardRecordKeys.filter((entry) => entry.xpEligible === false).map((entry) => entry.templateId),
        refusals: {
          wrongUnitOk: wrongUnitValidation.ok, wrongUnitReason: wrongUnitValidation.reason,
          unknownKeyOk: unknownKeyValidation.ok, unknownKeyReason: unknownKeyValidation.reason,
          uncoveredKeyOk: uncoveredKeyValidation.ok, uncoveredKeyReason: uncoveredKeyValidation.reason,
          v1KeyOk: v1KeyValidation.ok, v1KeyReason: v1KeyValidation.reason,
          walkingOk: walkingValidation.ok, walkingReason: walkingValidation.reason,
          callerScore: { ok: callerScore.ok, reason: callerScore.reason },
          callerYield: { ok: callerYield.ok, reason: callerYield.reason },
          excludedScore: { status: excludedScore.status, reason: excludedScore.reason },
          wrongUnitPlan: { status: wrongUnitPlanVerdict.status, reason: wrongUnitPlanVerdict.reason },
        },
      };
      out.data.evaluators = {
        count: evaluatorFacts.length,
        positiveAllCompleted,
        negativeAllFailed,
        incompleteAllIncomplete,
        deadlineAllFailed,
        orderIndependentAll,
        templates: evaluatorFacts,
      };
      out.data.coverage = {
        schemaVersion: coverage.schemaVersion,
        totalReservedKeys: coverage.totalReservedKeys,
        coveredCount: coverage.coveredCount,
        uncoveredCount: coverage.uncoveredCount,
        coveredKeys: coverage.coveredKeys,
        uncoveredKeys: coverage.uncoveredKeys,
        coveredContextPolicyKeys: coverage.coveredContextPolicyKeys.length,
        uncoveredContextPolicyKeys: coverage.uncoveredContextPolicyKeys.length,
        unconsumedContextPolicyKeys: coverage.unconsumedContextPolicyKeys.length,
        entries: coverage.entries.length,
        validateOk: coverageValidated.ok,
        entriesTruth: coverageEntriesTruth,
      };
      out.data.determinism = {
        iterations,
        repeatedStable,
        iterationDigests,
        timing,
        perTemplatePairMsAvg: Math.round((timing.avgMs / 15) * 1000) / 1000,
        templatesCount: chV2.V2_CHALLENGE_TEMPLATES.length,
        plansPlanned: 15 * iterations,
        evaluations: 15 * iterations * 2,
      };
      out.data.caps = {
        maxAttemptsPerTemplate: dirMod.CHALLENGE_DIRECTOR_LIMITS.maxAttemptsPerTemplate,
        maxRetainedAttempts: dirMod.CHALLENGE_DIRECTOR_LIMITS.maxRetainedAttempts,
        maxRecordRows: dirMod.CHALLENGE_DIRECTOR_LIMITS.maxRecordRows,
        maxRewardKeys: dirMod.CHALLENGE_DIRECTOR_LIMITS.maxRewardKeys,
        maxWorkZones: dirMod.CHALLENGE_DIRECTOR_LIMITS.maxWorkZones,
        xpMicroPerXp: progressMod.XP_MICRO_PER_XP,
        panelMaxChallengeRecords: panelMod.MISSIONS_PANEL_MAX_CHALLENGE_RECORDS,
        panelRefreshTicks: panelMod.MISSIONS_UI_REFRESH_TICKS,
        panelHotkey: panelMod.MISSIONS_PANEL_HOTKEY,
      };
      out.data.v1PanelContracts = {
        v1CatalogCount: v1.count,
        v1TemplateIds: v1.templates.map((template) => template.templateId),
        v1CatalogIds: v1.templates.map((template) => template.templateId).sort(),
      };
      out.data.pureOnlyV1State = {
        beforeDigest,
        afterDigest: rel.v1Digest(),
        tickBefore,
        tickAfter: sim.data().tick,
        unchanged: beforeDigest === rel.v1Digest() && tickBefore === sim.data().tick,
      };
      check(out.data.pureOnlyV1State.unchanged,
        'V2 357 pure catalog/evaluator verification must not alter live V1 state/tick');
      return out;
    })()`);
    for (const failure of v2ChallengesPure.failures) failures.push(failure);

    // 7. Live F4 panel + real V2 offer/accept/complete/reward/record flow.
    await evaluate(`(() => {
      const sim = window.sim;
      sim.params.paused = false;
      sim.keys.clear();
      sim.controls.gas = 0; sim.controls.brake = 0; sim.controls.turn = 0; sim.controls.handbrake = 0;
      return true;
    })()`);
    const panelOpenStart = Date.now();
    await pressKey('F4', 'F4', 115);
    const missionsOpened = await waitUntilExpression(`(() => {
      const sim = window.sim;
      if (!sim.panels.active || sim.panels.active.id !== 'missions') return null;
      const panel = sim.missionsPanel.panel;
      if (!panel || !panel.isOpen) return null;
      return {
        open: panel.isOpen,
        paused: sim.params.paused,
        tick: sim.data().tick,
        rows: document.querySelectorAll('#missions-challenge-templates [data-template-id]').length,
      };
    })()`, 8000);
    const panelOpenWallMs = Date.now() - panelOpenStart;
    check(Boolean(missionsOpened) && missionsOpened.open === true && missionsOpened.paused === true,
      `F4 must open the paused accessible missions dialog (${JSON.stringify(missionsOpened)})`, failures);

    const missionsV2Flow = await evaluate(`(async () => {
      const sim = window.sim;
      const rel = window.__relV2;
      const canon = rel.canon;
      const doc = document;
      const setTimeoutPromise = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const panel = sim.missionsPanel.panel;
      const dialog = panel.dialog;
      const status = () => panel.status.textContent;
      const director = sim.missions.director;
      const progress = sim.missions.progress;
      const panelMod = await import('/src/ui/missions-panel.js');
      const out = { failures: [], data: {} };
      const check = (condition, message, detail) => {
        if (!condition) out.failures.push(detail ? message + ': ' + JSON.stringify(detail) : message);
      };
      await setTimeoutPromise(120);

      const rows = [...doc.querySelectorAll('#missions-challenge-templates [data-template-id]')];
      const rowIds = rows.map((row) => row.getAttribute('data-template-id'));
      const v1Rows = rows.filter((row) => !(row.getAttribute('data-template-id') || '').startsWith('challenge-v2-'));
      const v2Rows = rows.filter((row) => (row.getAttribute('data-template-id') || '').startsWith('challenge-v2-'));
      const sampleRow = doc.getElementById('missions-challenge-template-challenge-v2-pedestrian-clearance');
      const text = dialog.textContent;
      const opened = {
        open: panel.isOpen,
        paused: sim.params.paused,
        role: dialog.getAttribute('role'),
        modal: dialog.getAttribute('aria-modal'),
        focusInside: dialog.contains(doc.activeElement),
        sections: doc.querySelectorAll('[data-missions-section]').length,
        rows: rows.length,
        uniqueRows: new Set(rowIds).size,
        v1Rows: v1Rows.length,
        v2Rows: v2Rows.length,
        summaryCount: doc.getElementById('missions-challenges-summary').getAttribute('data-template-count'),
        summaryFamilies: doc.getElementById('missions-challenges-summary').getAttribute('data-template-families'),
        campaignDomStages: doc.querySelectorAll('#missions-campaign-stages > *').length,
        tutorialDomSteps: doc.querySelectorAll('#missions-tutorial-steps > *').length,
        dailyDomRows: doc.querySelectorAll('#missions-daily-rows > *').length,
        hasDailyClaim: Boolean(doc.getElementById('missions-daily-claim')),
        hasTutorialStart: Boolean(doc.getElementById('missions-tutorial-start')),
        hasChallengeRequest: Boolean(doc.getElementById('missions-challenge-request-offer')),
        sampleExists: Boolean(sampleRow),
        sampleFamily: sampleRow ? sampleRow.getAttribute('data-family') : null,
        sampleThresholdKey: sampleRow ? sampleRow.getAttribute('data-threshold-key') : null,
        sampleThresholdUnit: sampleRow ? sampleRow.getAttribute('data-threshold-unit') : null,
        buttonsAllType: [...dialog.querySelectorAll('button')].length >= 30
          && [...dialog.querySelectorAll('button')].every((button) => button.getAttribute('type') === 'button'),
        forbidden: /(?:(?:^|[^a-z])-\\s*XP|XP\\s*loss|lost\\s+XP|will\\s+lose|\\bpenalt|pierdere|penaliz|negative\\s+XP)/i.test(text),
      };
      check(opened.open === true && opened.paused === true && opened.role === 'dialog'
        && opened.modal === 'true' && opened.focusInside === true,
      'missions dialog must open modal/paused with focus inside', opened);
      check(opened.sections === 5 && opened.campaignDomStages >= 8 && opened.dailyDomRows === 3
        && opened.tutorialDomSteps >= 0 && opened.hasDailyClaim && opened.hasTutorialStart && opened.hasChallengeRequest,
      'missions dialog must keep campaign/tutorial/daily/progress/challenge sections alive alongside V2', opened);
      check(opened.rows === 27 && opened.uniqueRows === 27 && opened.v1Rows === 12 && opened.v2Rows === 15
        && opened.summaryCount === '27' && String(opened.summaryFamilies).split(',').length === 11,
      'F4 panel must render 27 unique V1+V2 template rows without duplicates', {
        rows: opened.rows, unique: opened.uniqueRows, v1: opened.v1Rows, v2: opened.v2Rows,
        summary: opened.summaryCount, families: opened.summaryFamilies,
      });
      check(opened.sampleExists && opened.sampleFamily === 'pedestrians'
        && opened.sampleThresholdKey === 'pedestrian_clearance'
        && opened.sampleThresholdUnit === 'm',
      'V2 challenge row must show real family/key/unit', {
        sampleExists: opened.sampleExists, family: opened.sampleFamily,
        key: opened.sampleThresholdKey, unit: opened.sampleThresholdUnit,
      });
      check(opened.buttonsAllType === true && opened.forbidden === false,
        'missions dialog must use native type=button controls and never promise XP loss/penalties');

      // Real V2 query/panel timings (pure panelView/projection + open refresh).
      const viewTimes = [];
      let viewIterations = 50;
      for (let index = 0; index < viewIterations; index += 1) {
        const started = performance.now();
        director.panelView();
        viewTimes.push(performance.now() - started);
      }
      const projectionTimes = [];
      for (let index = 0; index < viewIterations; index += 1) {
        const started = performance.now();
        panelMod.projectChallengesReadModel(director.panelView());
        projectionTimes.push(performance.now() - started);
      }
      const refreshTimes = [];
      const baseRefreshTick = panel.stats().lastOutcome && Number.isInteger(panel.stats().lastOutcome.tick)
        ? panel.stats().lastOutcome.tick : sim.data().tick;
      for (let index = 1; index <= 10; index += 1) {
        const started = performance.now();
        panel.refresh(baseRefreshTick + index * panelMod.MISSIONS_UI_REFRESH_TICKS);
        refreshTimes.push(performance.now() - started);
      }

      // V1 daily/tutorial controls remain live and refuse/credit nothing before completion.
      const balanceStart = progress.readModel().balanceMicroXp;
      const entriesStart = progress.readModel().entries.length;
      doc.getElementById('missions-daily-claim').click();
      const dailyClaimStatus = status();
      const balanceAfterDaily = progress.readModel().balanceMicroXp;
      doc.getElementById('missions-tutorial-start').click();
      const tutorialStartStatus = status();
      const tutorialStateAfterStart = sim.missions.tutorial.readModel().state;
      const tutorialStepsAfterStart = doc.querySelectorAll('#missions-tutorial-steps > *').length;
      const tutorialXpWrites = sim.missions.tutorial.readModel().xpWrites;
      const balanceAfterTutorial = progress.readModel().balanceMicroXp;
      check(balanceStart === balanceAfterDaily && balanceAfterDaily === balanceAfterTutorial
        && /NO_REWARDS|NOT_CLAIMABLE|REFUSED|NO_DAILY|REWARD/i.test(dailyClaimStatus)
        && tutorialStateAfterStart === 'ACTIVE' && tutorialStepsAfterStart === 5 && tutorialXpWrites === 0,
      'V1 daily claim refusal and tutorial start must work with zero XP change', {
        balanceStart, dailyClaimStatus, balanceAfterDaily,
        tutorialStartStatus, tutorialStateAfterStart, tutorialStepsAfterStart, tutorialXpWrites,
      });

      const preFlow = {
        balanceMicroXp: progress.readModel().balanceMicroXp,
        entriesLength: progress.readModel().entries.length,
        entries: canon(progress.readModel().entries),
        campaign: canon(sim.missions.campaign.snapshot()),
        tutorial: canon(sim.missions.tutorial.snapshot()),
        daily: canon(sim.missions.daily.snapshot()),
        unlocks: canon(sim.missions.campaign.unlocks()),
        rewards: canon(sim.missions.campaign.rewardRows()),
        fleet: canon(sim.fleetActors.list().map((actor) => ({
          vehicleId: actor.vehicleId, driverKind: actor.driverKind, classId: actor.classId,
          profileId: actor.profileId, incarnation: actor.incarnation,
        })).sort((left, right) => (left.vehicleId < right.vehicleId ? -1 : 1))),
        modes: canon(sim.modes.listVehicles().map((vehicle) => vehicle.vehicleId).sort()),
      };

      // Offer/decline V1 templates until a real V2 template offer is scheduled.
      director.advance(1800);
      let offer = director.readModel().activeOffer;
      const v1Declined = [];
      const attempts = [];
      let attemptsCount = 0;
      while (attemptsCount < 24) {
        attemptsCount += 1;
        if (!offer) {
          doc.getElementById('missions-challenge-request-offer').click();
          attempts.push({ step: 'request', status: status() });
          offer = director.readModel().activeOffer;
        }
        if (offer && offer.templateId.startsWith('challenge-v2-')) break;
        if (offer) {
          doc.getElementById('missions-challenge-decline').click();
          v1Declined.push({ templateId: offer.templateId, status: status() });
          const cooldown = director.readModel().cooldownUntilTick;
          director.advance(cooldown + 1);
          offer = null;
        }
      }
      check(Boolean(offer), 'V2 offer flow must obtain a V2 template offer from the composed catalog', {
        attemptsCount, attempts, v1Declined: v1Declined.length,
      });
      if (!offer) {
        out.data = { opened, v1Declined, attempts, timings: {} };
        return out;
      }
      const offerRecord = {
        templateId: offer.templateId,
        family: offer.family,
        title: offer.title,
        thresholdKey: offer.plan ? offer.plan.thresholds.thresholdKey : null,
        thresholdUnit: offer.plan ? offer.plan.thresholds.thresholdUnit : null,
        thresholdValue: offer.plan ? offer.plan.thresholds.thresholdValue : null,
        domTemplateId: doc.getElementById('missions-challenge-offer').getAttribute('data-template-id'),
        domText: doc.getElementById('missions-challenge-offer').textContent,
        status: status(),
        v1DeclinedCount: v1Declined.length,
      };
      check(offerRecord.templateId.startsWith('challenge-v2-')
        && offerRecord.domTemplateId === offerRecord.templateId
        && offerRecord.domText.includes('Premise:') && offerRecord.domText.includes('Deadline tick:')
        && Boolean(offerRecord.thresholdKey) && Boolean(offerRecord.thresholdUnit),
      'V2 offer must render its real template, premise, deadline and threshold key/unit', offerRecord);

      doc.getElementById('missions-challenge-accept').click();
      const accepted = director.readModel().activeInstance;
      const acceptStatus = status();
      const balanceAfterAccept = progress.readModel().balanceMicroXp;
      const duplicateAccept = panel.sendIntent('challengeAccept', {});
      check(accepted && accepted.state === 'ACCEPTED' && accepted.templateId === offerRecord.templateId
        && doc.getElementById('missions-challenge-instance').getAttribute('data-template-id') === offerRecord.templateId
        && balanceAfterAccept === preFlow.balanceMicroXp,
      'panel Accept must accept the V2 offer without changing XP', {
        acceptedState: accepted && accepted.state, acceptedTemplate: accepted && accepted.templateId,
        acceptStatus, balanceAfterAccept, before: preFlow.balanceMicroXp,
      });
      check(duplicateAccept.code === 'DUPLICATE' && duplicateAccept.duplicate === true
        && status().includes('DUPLICATE'),
      'duplicate V2 Accept must surface real DUPLICATE through the panel', {
        code: duplicateAccept.code, duplicate: duplicateAccept.duplicate, status: status(),
      });

      director.activateInstance();
      const active = director.readModel().activeInstance;
      const plan = active && active.plan;
      const activeTemplate = plan ? sim.v2Challenges.catalog.template(plan.templateId ?? active.templateId) : null;
      check(Boolean(active) && active.state === 'ACTIVE' && Boolean(plan) && Boolean(activeTemplate),
        'V2 instance must activate with a real plan/template', {
          state: active && active.state, templateId: active && active.templateId,
        });
      const buildObservation = (index, tick) => {
        const zoneId = plan.zones[0].zoneId;
        const v = plan.thresholds.thresholdValue;
        const key = plan.thresholds.thresholdKey;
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
        buildObservation(index, plan.startTick + 10 + index * 5)
      ));
      const dayStartMs = Date.UTC(2026, 11, 17) - 120 * 60_000;
      const calendarDay = {
        timeZone: 'Europe/Athens',
        localDate: '2026-12-17',
        dayStartMs,
        dayLengthMs: 86_400_000,
        utcOffsetMinutes: 120,
        observedAtMs: dayStartMs + 3_600_000,
      };
      const evaluateStarted = performance.now();
      const completed = director.evaluateInstance(observations, { calendarDay });
      const directorEvaluateMs = Math.round((performance.now() - evaluateStarted) * 1000) / 1000;
      const completedFacts = {
        ok: completed.ok, status: completed.status, state: completed.state,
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
      const expectedRewardXp = 100;
      const xpMicro = 1_000_000;
      const lastTick = panel.stats().lastOutcome && Number.isInteger(panel.stats().lastOutcome.tick)
        ? panel.stats().lastOutcome.tick : 0;
      panel.refresh(Math.max(lastTick, director.readModel().simulatedTick) + 12);
      const records = [...doc.querySelectorAll('#missions-challenge-records [data-record-key]')];
      const readAfter = progress.readModel();
      const entryAdded = readAfter.entries[readAfter.entries.length - 1] || null;
      const entriesPrefixSame = preFlow.entriesLength === 0
        ? true
        : canon(readAfter.entries.slice(0, preFlow.entriesLength)) === preFlow.entries;
      const afterFlow = {
        balance: readAfter.balanceMicroXp,
        entries: readAfter.entries.length,
        entriesPrefixSame,
        entryAdded: entryAdded ? {
          causeId: entryAdded.causeId,
          causeType: entryAdded.causeType,
          amountMicroXp: entryAdded.amountMicroXp,
        } : null,
        debits: readAfter.debits,
        level: readAfter.level,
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
        campaignUnchanged: canon(sim.missions.campaign.snapshot()) === preFlow.campaign,
        tutorialUnchanged: canon(sim.missions.tutorial.snapshot()) === preFlow.tutorial,
        dailyUnchanged: canon(sim.missions.daily.snapshot()) === preFlow.daily,
        unlocksUnchanged: canon(sim.missions.campaign.unlocks()) === preFlow.unlocks,
        rewardsUnchanged: canon(sim.missions.campaign.rewardRows()) === preFlow.rewards,
        fleetUnchanged: canon(sim.fleetActors.list().map((actor) => ({
          vehicleId: actor.vehicleId, driverKind: actor.driverKind, classId: actor.classId,
          profileId: actor.profileId, incarnation: actor.incarnation,
        })).sort((left, right) => (left.vehicleId < right.vehicleId ? -1 : 1))) === preFlow.fleet,
        modesUnchanged: canon(sim.modes.listVehicles().map((vehicle) => vehicle.vehicleId).sort()) === preFlow.modes,
        unlocksBlockedTaxis: sim.missions.campaign.unlocks().blockedTaxis,
        unlocksRevoked: sim.missions.campaign.unlocks().revoked,
        directorRewardKeys: director.readModel().rewardKeys,
        directorRecords: director.readModel().records.length,
        forbiddenDialog: /(?:(?:^|[^a-z])-\\s*XP|XP\\s*loss|lost\\s+XP|will\\s+lose|\\bpenalt|pierdere|penaliz)/i.test(dialog.textContent),
      };
      check(completedFacts.ok === true && completedFacts.status === 'COMPLETED'
        && completedFacts.state === 'COMPLETED' && completedFacts.verdictStatus === 'COMPLETED'
        && completedFacts.rewardStatus === 'GRANTED' && completedFacts.rewardGranted === true
        && completedFacts.rewardKey === 'challenge-reward(' + offerRecord.family + ',2026-12-17)'
        && completedFacts.creditedXp === 100 && completedFacts.xpDelta === 100
        && completedFacts.reactionTone === 'CELEBRATION' && completedFacts.reactionXpDelta === 0
        && completedFacts.reactionPenalty === 'NONE'
        && completedFacts.recordOutcome === 'NEW_RECORD'
        && completedFacts.recordKey === offerRecord.templateId + '@v1',
      'real V2 director evaluation must complete with reward/record and zero penalty', completedFacts);
      check(afterFlow.entries === preFlow.entriesLength + 1
        && afterFlow.balance === preFlow.balanceMicroXp + expectedRewardXp * xpMicro
        && afterFlow.debits === 0 && afterFlow.entriesPrefixSame
        && afterFlow.entryAdded && afterFlow.entryAdded.causeId === completedFacts.rewardKey
        && afterFlow.entryAdded.amountMicroXp === expectedRewardXp * xpMicro
        && afterFlow.level >= 1,
      'V2 completion must credit XP exactly once with no debit path and preserve prior entries', {
        before: preFlow.balanceMicroXp, after: afterFlow.balance, entriesBefore: preFlow.entriesLength,
        entriesAfter: afterFlow.entries, debits: afterFlow.debits, entryAdded: afterFlow.entryAdded,
      });
      check(afterFlow.recordRows === 1 && afterFlow.recordKeys[0] === completedFacts.recordKey
        && afterFlow.recordTemplateIds[0] === offerRecord.templateId
        && afterFlow.summaryRecords === '1' && afterFlow.recordsText.includes(offerRecord.templateId)
        && afterFlow.lastResultTemplateId === offerRecord.templateId
        && afterFlow.lastResultText.includes('COMPLETED') && afterFlow.lastResultText.includes('Reward')
        && afterFlow.lastResultText.includes('Reaction:')
        && afterFlow.templateRows === 27 && afterFlow.directorRecords === 1
        && afterFlow.directorRewardKeys.length === 1,
      'panel must display the real V2 completed result and one record without duplicates', {
        recordRows: afterFlow.recordRows, recordKeys: afterFlow.recordKeys,
        summaryRecords: afterFlow.summaryRecords, templateRows: afterFlow.templateRows,
        directorRecords: afterFlow.directorRecords, directorRewardKeys: afterFlow.directorRewardKeys,
      });
      check(afterFlow.campaignUnchanged && afterFlow.tutorialUnchanged && afterFlow.dailyUnchanged
        && afterFlow.unlocksUnchanged && afterFlow.rewardsUnchanged && afterFlow.fleetUnchanged
        && afterFlow.modesUnchanged && afterFlow.unlocksBlockedTaxis === 0 && afterFlow.unlocksRevoked === 0
        && afterFlow.forbiddenDialog === false,
      'V2 completion must leave campaign/tutorial/daily/unlocks/vehicles unchanged and blockedTaxis=0', {
        campaignUnchanged: afterFlow.campaignUnchanged, tutorialUnchanged: afterFlow.tutorialUnchanged,
        dailyUnchanged: afterFlow.dailyUnchanged, unlocksUnchanged: afterFlow.unlocksUnchanged,
        rewardsUnchanged: afterFlow.rewardsUnchanged, fleetUnchanged: afterFlow.fleetUnchanged,
        modesUnchanged: afterFlow.modesUnchanged, blockedTaxis: afterFlow.unlocksBlockedTaxis,
        revoked: afterFlow.unlocksRevoked, forbiddenDialog: afterFlow.forbiddenDialog,
      });
      const duplicateEval = director.evaluateInstance([], { calendarDay });
      check(duplicateEval.ok === true && duplicateEval.duplicate === true
        && progress.readModel().entries.length === afterFlow.entries
        && progress.readModel().balanceMicroXp === afterFlow.balance,
      'duplicate V2 evaluation must add zero XP/records', {
        ok: duplicateEval.ok, duplicate: duplicateEval.duplicate,
        entries: progress.readModel().entries.length, balance: progress.readModel().balanceMicroXp,
      });
      const refused = panel.sendIntent('challengeRequestOffer', {});
      check(refused.ok === false && typeof refused.code === 'string' && status().includes(refused.code),
      'panel offer refusal during cooldown must show real closed code in status', {
        ok: refused.ok, code: refused.code, reason: refused.reason, status: status(),
      });

      out.data = {
        opened,
        timings: {
          panelView: rel.timingStats(viewTimes),
          projection: rel.timingStats(projectionTimes),
          panelRefresh: rel.timingStats(refreshTimes),
        },
        v1Actions: {
          dailyClaimStatus,
          tutorialStartStatus,
          tutorialStateAfterStart,
          tutorialStepsAfterStart,
          tutorialXpWrites,
          v1DeclinedCount: v1Declined.length,
          v1DeclinedTemplates: v1Declined.map((entry) => ({ templateId: entry.templateId })),
        },
        offer: offerRecord,
        accepted: {
          state: accepted && accepted.state,
          templateId: accepted && accepted.templateId,
          acceptStatus,
          duplicateAccept: { code: duplicateAccept.code, duplicate: duplicateAccept.duplicate },
        },
        completed: completedFacts,
        directorEvaluateMs,
        afterCompletion: afterFlow,
        duplicateEval: { ok: duplicateEval.ok, duplicate: duplicateEval.duplicate },
        panelRefusal: { ok: refused.ok, code: refused.code, status: status() },
      };
      return out;
    })()`);
    for (const failure of missionsV2Flow.failures) failures.push(failure);

    // Escape closes the dialog and restores prior state; check closed zero reads.
    await pressKey('Escape', 'Escape', 27);
    const closedAfterEscape = await waitUntilExpression(`(() => {
      const sim = window.sim;
      if (sim.panels.active) return null;
      const panel = sim.missionsPanel.panel;
      if (panel.isOpen) return null;
      return { paused: sim.params.paused };
    })()`, 6000);
    const closedCheck = await evaluate(`(() => {
      const sim = window.sim;
      const panel = sim.missionsPanel.panel;
      const readsBefore = sim.missionsUi.stats().reads;
      const rendersBefore = panel.stats().renders;
      const closed = panel.refresh(0);
      return {
        code: closed.code,
        reads: closed.reads,
        renders: closed.renders,
        serviceReadsDelta: sim.missionsUi.stats().reads - readsBefore,
        rendersDelta: panel.stats().renders - rendersBefore,
        active: sim.panels.active ? sim.panels.active.id : null,
        open: panel.isOpen,
        paused: sim.params.paused,
        v2ContextsPresent: Boolean(sim.v2Contexts && sim.v2Contexts.index && sim.v2Contexts.policy),
        v2ChallengesPresent: Boolean(sim.v2Challenges && sim.v2Challenges.catalog && sim.v2Challenges.validateCoverage),
      };
    })()`);
    const missionsV2PanelClose = { opened: missionsOpened, openWallMs: panelOpenWallMs, closedAfterEscape, closedCheck };
    check(Boolean(closedAfterEscape) && closedAfterEscape.paused === false,
      `Escape must close the missions dialog and restore unpaused driving (${JSON.stringify(closedAfterEscape)})`, failures);
    check(closedCheck.active === null && closedCheck.open === false
      && closedCheck.code === 'SKIPPED_CLOSED' && closedCheck.reads === 0 && closedCheck.renders === 0
      && closedCheck.serviceReadsDelta === 0 && closedCheck.rendersDelta === 0,
    `closed missions panel must return to zero reads/renders (${JSON.stringify(closedCheck)})`, failures);
    check(closedCheck.v2ContextsPresent && closedCheck.v2ChallengesPresent,
      'V2 diagnostic handles must remain present after panel flow', failures);

    // 8. V1 flows alongside V2: fleet accessibility, economy/company, savefile/checkpoint, destruction.
    await evaluate(`(() => {
      const sim = window.sim;
      sim.params.paused = true;
      sim.keys.clear();
      return true;
    })()`);
    const fleetAccess = await evaluate(`window.__relV2.fleetAccess()`);
    check(fleetAccess.counts.vehicles === 64 && fleetAccess.counts.taxis === 24 && fleetAccess.counts.civilians === 40
      && fleetAccess.taxis === 24 && fleetAccess.civilians === 40
      && fleetAccess.uniqueIds === 64 && fleetAccess.selectedOk === 64 && fleetAccess.failed.length === 0
      && fleetAccess.blockedTaxis === 0 && fleetAccess.revoked === 0
      && fleetAccess.allTaxisSelectable === true && fleetAccess.allVehiclesDrivable === true
      && fleetAccess.baseAccessPreserved === true
      && fleetAccess.taxiHealthConsistent === true && fleetAccess.taxiHubOk === true,
    `all 64 fleet actors (24 taxis + 40 civilians) must remain selectable/accessible with blockedTaxis=0 (${JSON.stringify(fleetAccess)})`, failures);

    const economyFlow = await evaluate(`(async () => {
      const sim = window.sim;
      sim.params.paused = true;
      const economy = sim.economy;
      const tick = Math.max(sim.data().tick, economy.kpi.tick(), economy.ledger.tick(),
        Number.isFinite(economy.clock.tick) ? economy.clock.tick : 0);
      const quote = economy.tariff.quote({
        rideId: 'release-v2-ride-1',
        requestId: 'release-v2-request-1',
        taxiId: 'taxi:release:1',
        vehicleKind: 'TAXI',
        plannedDistanceM: 2500,
        referenceDurationSeconds: 120,
        tick,
      });
      const settled = economy.ledger.settle({
        rideId: 'release-v2-ride-1',
        state: 'COMPLETED',
        reason: null,
        tick,
        passengerAboard: true,
      });
      const duplicate = economy.ledger.settle({
        rideId: 'release-v2-ride-1',
        state: 'COMPLETED',
        reason: null,
        tick,
        passengerAboard: true,
      });
      const kpiSettlement = economy.kpi.applySettlement({
        rideId: 'release-v2-ride-1',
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
      sim.params.paused = false;
      const deadline = Date.now() + 5000;
      let hudText = '';
      while (Date.now() < deadline) {
        const hud = document.getElementById('economy-hud');
        hudText = hud ? hud.textContent : '';
        if (hudText.includes(formatted)) break;
        await new Promise((resolveWait) => setTimeout(resolveWait, 80));
      }
      sim.params.paused = true;
      const evolution = sim.company.evolution;
      const finance = sim.company.finance;
      const companyTick = Math.max(sim.data().tick, finance.tick(), evolution.tick());
      const fixed = evolution.applyFixedCosts({ tick: companyTick });
      const ride = evolution.recordRideCost({
        rideId: 'release-v2-company-ride-1',
        tick: companyTick,
        terminalState: 'COMPLETED',
        terminalReason: null,
        passengerAboard: true,
        revenueMinorUnits: 100_000,
        plannedDistanceM: 2500,
        incidentCount: 0,
        settlementId: 'ride-settlement:release-v2-company-ride-1',
        pricingVersion: 'tariffs-sda-v1',
      });
      const totals = finance.totals();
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
        hudRole: document.getElementById('economy-hud') ? document.getElementById('economy-hud').getAttribute('role') : null,
        hudForbidden: /(?:(?:^|[^a-z])-\\s*XP|XP\\s*loss|lost\\s+XP|will\\s+lose|\\bpenalt|pierdere|penaliz|negative\\s+XP)/i.test(hudText),
        company: {
          fixedStatus: fixed.status,
          rideStatus: ride.status,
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
    check(economyFlow.quoteStatus === 'QUOTED' && economyFlow.settlementStatus === 'SETTLED'
      && economyFlow.duplicateStatus === 'DUPLICATE' && economyFlow.duplicateFlag === true
      && economyFlow.kpiStatus === 'ACCEPTED' && economyFlow.hudMatched === true
      && economyFlow.hudRole === 'status' && economyFlow.hudForbidden === false,
    `real economy quote/settlement/duplicate/KPI must reach the live HUD alongside V2 (${JSON.stringify(economyFlow)})`, failures);
    check(economyFlow.company.fixedStatus === 'APPLIED' && economyFlow.company.rideStatus === 'RECORDED'
      && economyFlow.company.profitMinorUnits < 0 && economyFlow.company.profitIsNegative === true
      && economyFlow.company.xpWrites === 0 && economyFlow.company.economyWrites === 0
      && economyFlow.company.historyScans === 0,
    `real company fixed/ride costs must record negative profit with zero XP/economy/history-scan writes (${JSON.stringify(economyFlow.company)})`, failures);

    const persistence = await evaluate(`(async () => {
      const sim = window.sim;
      sim.params.paused = true;
      sim.keys.clear();
      const tick = sim.data().tick;
      const progress = sim.missions.progress;
      const remap = await sim.settings.remap('TAKE_MANUAL', 'F6');
      const xpExpected = progress.readModel().balanceMicroXp;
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
      const checkpointStatus = sim.checkpoints.status();
      return {
        tick,
        xpExpected,
        creditRemap: { remapOk: remap.ok === true, binding: sim.settings.controlPreferences.bindings.TAKE_MANUAL },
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
        checkpointStatus: {
          storage: checkpointStatus.storage,
          intervalTicks: checkpointStatus.intervalTicks,
          boot: checkpointStatus.boot,
        },
        text: result.text,
      };
    })()`);
    if (persistence.error) throw new Error(`V1 savefile export failed: ${JSON.stringify(persistence.error)}`);
    check(persistence.creditRemap.remapOk === true && persistence.creditRemap.binding === 'F6'
      && persistence.exportDbUnchanged === true,
    `setting remap pad and read-only export must leave DB unchanged (${JSON.stringify({ remap: persistence.creditRemap, unchanged: persistence.exportDbUnchanged })})`, failures);
    check(persistence.export.ok && persistence.export.claimsBrowserWrite === false
      && persistence.export.writes === 0 && persistence.export.fileReadyForDownload === true
      && persistence.export.textBytes === persistence.export.sizes.totalBytes
      && persistence.export.sizes.capBytes === 12285272
      && persistence.export.textBytes <= persistence.export.sizes.capBytes
      && persistence.export.summaryXp === persistence.xpExpected
      && typeof persistence.export.filename === 'string' && persistence.export.filename.endsWith('.sdasave'),
    `V1 .sdasave export must still work alongside V2 with real XP summary and under budget (${JSON.stringify({
      export: persistence.export, xpExpected: persistence.xpExpected,
    })})`, failures);
    check(persistence.preview.ok === true && persistence.preview.tick === persistence.tick
      && persistence.preview.xp === persistence.xpExpected && persistence.preview.replacesProgress === true
      && persistence.preview.xpPenalty === false && persistence.read.ok === true,
    `V1 savefile preview/read must validate exported V2-state save (${JSON.stringify({ preview: persistence.preview, read: persistence.read })})`, failures);
    check(persistence.checkpointStatus.storage.state === 'READY'
      && persistence.checkpointStatus.storage.role === 'WRITER'
      && persistence.checkpointStatus.intervalTicks === 1800,
    `V1 checkpoint storage must remain READY/WRITER with 1800-tick interval (${JSON.stringify(persistence.checkpointStatus)})`, failures);

    const importResult = await evaluate(`(async () => {
      const sim = window.sim;
      const text = ${JSON.stringify(persistence.text)};
      const xpExpected = ${JSON.stringify(persistence.xpExpected)};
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
      const latest = await sim.checkpoints.loadLatest();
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
        xpExpected,
        afterImportChanged: beforePreview !== afterImport,
        live,
        latestCheckpoint: latest ? {
          ok: latest.ok === true || latest.status === 'SELECTED' || latest.status === 'LOADED' || latest.status === 'READY',
          status: latest.status ?? null,
          code: latest.code ?? null,
          generation: latest.generation ?? null,
          tick: latest.tick ?? null,
        } : null,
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
    `tampered V1 savefile must be refused without writes (${JSON.stringify(importResult.tampered)})`, failures);
    check(importResult.preview.ok === true && importResult.preview.writes === 0
      && importResult.preview.dbUnchanged === true,
    `savefile preview must write nothing (${JSON.stringify(importResult.preview)})`, failures);
    check(importResult.imported.ok === true && importResult.imported.committed === true
      && importResult.imported.durable === true && importResult.imported.published === true
      && importResult.imported.xpBalanceMicroXp === importResult.xpExpected
      && importResult.imported.rewardsReapplied === 0
      && importResult.imported.offlineTicksCredited === 0
      && importResult.imported.offlineIncomeMinorUnits === 0
      && importResult.afterImportChanged === true,
    `confirmed V1 savefile import must commit atomically with zero reward/offline credit alongside V2 (${JSON.stringify(importResult.imported)})`, failures);
    check(importResult.live.paused === true && importResult.live.seat === null
      && importResult.live.openSegments === 0
      && importResult.live.modes.every((mode) => mode === 'AUTO')
      && importResult.live.xpBalance === importResult.xpExpected
      && importResult.live.settingsBinding === 'F6'
      && Math.abs(importResult.live.hero.x - 45) > 1
      && importResult.live.reloadScheduled === false
      && importResult.live.checkpointCount >= 1 && importResult.live.progressRowCount >= 1
      && importResult.live.settingsRows >= 1,
    `savefile import must replace live state, restore settings, preserve XP and launch PAUSED/AUTO without reload (${JSON.stringify(importResult.live)})`, failures);
    check(importResult.importedAgain.ok === true && importResult.importedAgain.xpDelta === 0
      && importResult.importedAgain.rewardsReapplied === 0
      && importResult.importedAgain.offlineTicksCredited === 0,
    `second identical V1 save import must be idempotent (${JSON.stringify(importResult.importedAgain)})`, failures);
    check(importResult.latestCheckpoint && importResult.latestCheckpoint.ok === true,
      `V1 checkpoint loadLatest must load the exported/imported generation alongside V2 (${JSON.stringify(importResult.latestCheckpoint)})`, failures);
    check(importResult.storage.totalJsonBytes > 0 && importResult.storage.checkpointRowBytes > 0
      && importResult.storage.checkpointRowBytes <= 1048576
      && persistence.export.textBytes <= 12285272,
    `storage must be measurable and within published V1 budgets (${JSON.stringify(importResult.storage)})`, failures);

    // Destruction flow alongside V2 (break -> feedback -> sealed replay -> reset).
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
      sim.params.paused = true;
      sim.keys.clear();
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
        incidentId: 'release-v2-break',
      });
      feedback.updateWorld();
      feedback.updateHud(tick);
      const hud = document.getElementById('destruction-feedback-hud');
      const hudSnapshot = {
        hidden: hud.hidden,
        role: hud.getAttribute('role'),
        text: hud.textContent,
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
      const progressAfterBreak = canonical(sim.missions.progress.snapshot());
      const ledgerAfterBreak = canonical(sim.economy.ledger.snapshot());
      const resetTick = sim.data().tick;
      const reset = d.worldReset({ tick: resetTick, reason: 'SCENARIO_RESET', resetId: 'release-v2-reset' });
      step(1);
      const objectsAfterReset = d.stats().objects;
      const feedbackAfterReset = feedback.stats();
      const hudAfterReset = document.getElementById('destruction-feedback-hud');
      const progressAfterReset = canonical(sim.missions.progress.snapshot());
      const ledgerAfterReset = canonical(sim.economy.ledger.snapshot());
      return {
        target: { objectId: target.objectId, archetype: target.archetype, chainPack: target.chainPack },
        response: {
          ok: response.ok === true, status: response.status,
          events: response.events.length, eventType: response.events[0] ? response.events[0].type : null,
        },
        busEvents: busEvents.length,
        feedback: {
          reactionsBefore: feedbackBefore,
          reactionsAfter: reactions.length,
          latestType: latest ? latest.type : null,
          latestVisual: latest && latest.visual ? latest.visual.kind : null,
          fragmentsActive: feedbackAfter.feedback.fragments.active,
          shockRingsActive: feedbackAfter.feedback.shockRings.active,
          worldAllocations: feedbackAfter.world.allocations + feedbackAfter.world.perFrameAllocations,
        },
        hud: hudSnapshot,
        replay: {
          ok: Boolean(sealed && sealed.ok === true && sealedChunk && sealedProjection && sealedProjection.ok === true),
          reactions: sealedProjection && Array.isArray(sealedProjection.reactions) ? sealedProjection.reactions.length : 0,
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
          ok: reset.ok === true, status: reset.status, generation: reset.generation,
          objectsReopened: reset.objectsReopened,
          objectsIntact: objectsAfterReset.intact, objectsBroken: objectsAfterReset.broken,
          feedbackFragmentsAfterReset: feedbackAfterReset.feedback.fragments.active,
          hudHiddenAfterReset: hudAfterReset.hidden,
        },
        objectsBefore,
        decorResetHandle: Boolean(sim.decorReset && typeof sim.decorReset.worldReset === 'function'),
      };
    })()`);
    check(destructionFlow.response.ok === true && destructionFlow.response.status === 'BROKEN'
      && destructionFlow.response.events === 1 && destructionFlow.response.eventType === 'DESTRUCTIBLE_BROKEN'
      && destructionFlow.busEvents === 1,
    `V1 destructible impact must break one object and publish one real event alongside V2 (${JSON.stringify({ target: destructionFlow.target, response: destructionFlow.response, busEvents: destructionFlow.busEvents })})`, failures);
    check(destructionFlow.feedback.latestType === 'DESTRUCTIBLE_BROKEN'
      && destructionFlow.feedback.reactionsAfter === destructionFlow.feedback.reactionsBefore + 1
      && destructionFlow.feedback.fragmentsActive === 3 && destructionFlow.feedback.shockRingsActive === 1
      && destructionFlow.feedback.latestVisual === 'SHOCK_RING'
      && destructionFlow.feedback.worldAllocations === 0,
    `V1 destruction feedback must react once with 3 fragments + 1 shock ring and no allocations (${JSON.stringify(destructionFlow.feedback)})`, failures);
    check(destructionFlow.hud.hidden === false && destructionFlow.hud.role === 'status'
      && /visual effect/i.test(destructionFlow.hud.text) && destructionFlow.hud.forbidden === false,
    `V1 destruction HUD must show accessible visual-effect text without forbidden copy (${JSON.stringify(destructionFlow.hud)})`, failures);
    check(destructionFlow.replay.ok === true && destructionFlow.replay.artifactsZero === true,
      `V1 sealed destruction replay projection must keep zero artifacts alongside V2 (${JSON.stringify(destructionFlow.replay)})`, failures);
    check(destructionFlow.progression.progressUnchangedOnBreak && destructionFlow.progression.ledgerUnchangedOnBreak
      && destructionFlow.progression.progressUnchangedOnReset && destructionFlow.progression.ledgerUnchangedOnReset,
    `V1 destruction/reset must write zero progression or ledger state (${JSON.stringify(destructionFlow.progression)})`, failures);
    check(destructionFlow.reset.ok === true && destructionFlow.reset.objectsIntact === 35
      && destructionFlow.reset.objectsBroken === 0
      && destructionFlow.reset.feedbackFragmentsAfterReset === 0
      && destructionFlow.reset.hudHiddenAfterReset === true && destructionFlow.decorResetHandle === true,
    `V1 decor reset must reopen 35 intact objects and clear feedback/HUD (${JSON.stringify(destructionFlow.reset)})`, failures);

    // V1 state after all flows: fleet still accessible, V2 handles still present.
    const fleetAccessAfter = await evaluate(`(async () => {
      const sim = window.sim;
      sim.params.paused = true;
      const access = window.__relV2.fleetAccess();
      return {
        ...access,
        v2ContextsPresent: Boolean(sim.v2Contexts && sim.v2Contexts.index && sim.v2Contexts.policy),
        v2ChallengesPresent: Boolean(sim.v2Challenges && sim.v2Challenges.catalog && sim.v2Challenges.validateCoverage),
        progressBalanceMicroXp: sim.missions.progress.readModel().balanceMicroXp,
      };
    })()`);
    check(fleetAccessAfter.selectedOk === 64 && fleetAccessAfter.failed.length === 0
      && fleetAccessAfter.blockedTaxis === 0 && fleetAccessAfter.v2ContextsPresent && fleetAccessAfter.v2ChallengesPresent,
    `all taxis/civilians must remain selectable after all V2 flows and handles preserved (${JSON.stringify(fleetAccessAfter)})`, failures);

    // 9. Resume, final frames, memory/performance metrics and error checks.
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
      v2ContextsVersion: window.sim.v2Contexts.version,
      v2ChallengesVersion: window.sim.v2Challenges.version,
      balanceMicroXp: window.sim.missions.progress.readModel().balanceMicroXp,
    }))()`);
    check(finalAfter.frames > finalBefore.frames && finalAfter.tick >= finalBefore.tick
      && finalAfter.paused === false && finalAfter.activePanel === null,
    `game must keep advancing frames after all V2/V1 flows (${JSON.stringify({ finalBefore, finalAfter })})`, failures);
    check(finalAfter.v2ContextsVersion === '356-v2-contexts-v1'
      && finalAfter.v2ChallengesVersion === '357-v2-challenges-v1'
      && finalAfter.balanceMicroXp === importResult.xpExpected,
    `V2 handles and V1 XP must remain stable after resume (${JSON.stringify({
      contexts: finalAfter.v2ContextsVersion, challenges: finalAfter.v2ChallengesVersion,
      balance: finalAfter.balanceMicroXp, expected: importResult.xpExpected,
    })})`, failures);
    check(errors.length === 0, `console errors: ${errors.slice(0, 8).join(' | ')}`, failures);

    report = {
      capturedAt: new Date().toISOString(),
      auditDate: '2026-12-20',
      node: {
        version: process.version,
        platform: process.platform,
        release: process.release?.name ?? null,
        cpus: cpus().length,
        totalMemoryBytes: totalmem(),
      },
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
      v2Catalog: v2CatalogResult,
      v2Contexts: v2ContextsResult,
      v2ChallengesPure,
      missionsV2Panel: missionsV2PanelClose,
      missionsV2Flow,
      fleetAccess,
      economyFlow,
      persistence,
      importResult,
      destructionFlow,
      fleetAccessAfter,
      finalState: {
        before: finalBefore,
        after: finalAfter,
        performanceMetrics: metricsAfterFlows,
        pageMemory: memoryAfterFlows.memory,
      },
      console: { errors, warnings: warnings.slice(0, 20), warningCount: warnings.length },
      budgets: {
        environmentLabel: 'headless Chrome (--headless=new, --enable-unsafe-swiftshader, --enable-precise-memory-info, --window-size=1280,720); actual WebGL renderer reported by page in glRenderer; timings are single-probe observations, not desktop-GPU certificates',
        renderer: {
          opticsMode: environment.renderer.opticsMode,
          isWebGL2: environment.renderer.isWebGL2,
          glRenderer: environment.renderer.glRenderer,
          glVendor: environment.renderer.glVendor,
          viewport: environment.viewport,
          freeDriveAvgFps: freeDrive.frames.avgFps,
          freeDriveFrameMsP95: freeDrive.frames.frameMsP95,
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
        v2Timings: {
          contextConsecutiveTicks120: v2ContextsResult.data.scenario.timings.consecutiveTicks,
          contextRepeatedQueries500: v2ContextsResult.data.scenario.timings.repeatedQueries,
          challengePure15Templates8Runs: v2ChallengesPure.data.determinism.timing,
          challengePerTemplatePairMsAvg: v2ChallengesPure.data.determinism.perTemplatePairMsAvg,
          challengePureEvaluations: v2ChallengesPure.data.determinism.evaluations,
          panelDirectorView50: missionsV2Flow.data.timings ? missionsV2Flow.data.timings.panelView : null,
          panelProjection50: missionsV2Flow.data.timings ? missionsV2Flow.data.timings.projection : null,
          panelRefresh10: missionsV2Flow.data.timings ? missionsV2Flow.data.timings.panelRefresh : null,
          directorEvaluateV2CompletionMs: missionsV2Flow.data.directorEvaluateMs ?? null,
          panelOpenWallMs: panelOpenWallMs,
          panelOpenWallNote: 'Node wall time from F4 keydown to first polled open state (80 ms poll quantization)',
        },
        v2Determinism: {
          contextsLiveVsFreshDecisionDigest: {
            live: v2ContextsResult.data.scenario.decisionDigest,
            fresh: v2ContextsResult.data.freshRun.decisionDigest,
            matches: v2ContextsResult.data.freshRun.matchesLive,
          },
          contextsTimelineDigest: {
            live: v2ContextsResult.data.scenario.ticks.timelineDigest,
            fresh: v2ContextsResult.data.freshRun.timelineDigest,
            ticks: v2ContextsResult.data.scenario.ticks.count,
          },
          challengesRepeatedRuns: {
            iterations: v2ChallengesPure.data.determinism.iterations,
            repeatedStable: v2ChallengesPure.data.determinism.repeatedStable,
            iterationDigests: v2ChallengesPure.data.determinism.iterationDigests,
          },
        },
        v2BoundedHandlesAndCaps: {
          contextLimits: v2ContextsResult.data.limits,
          contextPolicyStats: {
            storedDecisions: v2ContextsResult.data.policyStats.policy.storedDecisions,
            maxStoredDecisions: v2ContextsResult.data.policyStats.policy.maxStoredDecisions,
            indexFrames: v2ContextsResult.data.policyStats.index.frameCounts,
          },
          challengeCaps: v2ChallengesPure.data.caps,
          challengeStats: {
            catalogCount: 27,
            v2TemplateCount: 15,
            coveredKeys: 15,
            uncoveredKeys: 41,
            coverageEntries: 56,
          },
          panelTemplatesShown: missionsV2Flow.data.opened ? missionsV2Flow.data.opened.rows : null,
          panelRecordRowsShown: missionsV2Flow.data.afterCompletion ? missionsV2Flow.data.afterCompletion.recordRows : null,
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
    await writeFile(join(ARTIFACTS, 'release-v2.json'), JSON.stringify(report, null, 2));

    console.log(`Board/evidence: V1 ${board.v1Done}/67 Done (${board.validatedV1Evidence}/67 evidence), ` +
      `V2 355–357 ${board.v2FoundationDone}/3 Done (${board.validatedV2FoundationEvidence}/3 evidence), ` +
      `PBI 358 Done=${board.releaseDependencyDone}, all Done ${board.allDoneWithValidEvidence}/${board.allDoneTaskFiles} evidenced, ` +
      `evidenceForInProgress=${board.evidenceForInProgressCount}, gaps=${board.gapCount}, PBI 359=${board.releaseTask.state}`);
    console.log(`Manifest: ${manifest.packs} packs, ${manifest.meshes} meshes, ${manifest.bytes} bytes (published match: ${manifest.matchesPublished})`);
    console.log(`Boot: wall ${bootWallMs} ms (poll 100 ms), pageNow ${Math.round(environment.pageNowMs)} ms, ` +
      `renderer ${environment.renderer.opticsMode} / ${environment.renderer.glRenderer}`);
    console.log(`Free drive: ${freeDrive.wallFramesDelta} frames, ${freeDrive.tickDelta} ticks, ` +
      `${freeDrive.frames.avgFps} avg fps, ${freeDrive.frames.frameMsP95} ms p95, speed ${freeDrive.speedMps} m/s, ` +
      `moved ${freeDrive.movedM} m, draw ${freeDrive.dataEnd.draw}, tris ${freeDrive.dataEnd.tris}`);
    console.log(`V2 355: catalog self=${v2CatalogResult.checks.catalogSelfValid}, fixture preserved=${v2CatalogResult.data.fixture?.preserved}, ` +
      `defaults=${v2CatalogResult.data.fixture?.defaultsMarked}, unset=${v2CatalogResult.data.fixture?.reservedUnset}, ` +
      `rollback=${v2CatalogResult.data.fixture?.rollbackExact}, editRefused=${v2CatalogResult.data.fixture?.editRefused?.code}, ` +
      `atomic=${JSON.stringify(v2CatalogResult.data.fixture?.atomic)}, v1StateUnchanged=${v2CatalogResult.data.v1State?.unchanged}`);
    console.log(`V2 356: covered=${v2ContextsResult.data.coveredCompileBad === 0 ? 32 : '?'}/32, unconsumedRefused=${v2ContextsResult.data.unconsumedBad === 0 ? 24 : '?'}/24, ` +
      `ticks=${v2ContextsResult.data.scenario?.ticks?.count} unique=${v2ContextsResult.data.scenario?.ticks?.uniqueSignatures}, ` +
      `freshRunMatches=${v2ContextsResult.data.freshRun?.matchesLive}, v1Baseline=${JSON.stringify(v2ContextsResult.data.v1Baseline)}`);
    console.log(`V2 357: catalog=${v2ChallengesPure.data.catalog?.composedCount}, v1=${v2ChallengesPure.data.catalog?.v1Count}, v2=${v2ChallengesPure.data.catalog?.v2Count}, ` +
      `evaluators=${v2ChallengesPure.data.evaluators?.count}, coverage=${v2ChallengesPure.data.coverage?.coveredCount}/${v2ChallengesPure.data.coverage?.uncoveredCount}, ` +
      `repeatedStable=${v2ChallengesPure.data.determinism?.repeatedStable}`);
    console.log(`V2 panel flow: rows=${missionsV2Flow.data.opened?.rows}, v1Declined=${missionsV2Flow.data.v1Actions?.v1DeclinedCount}, ` +
      `offer=${missionsV2Flow.data.offer?.templateId}, completed=${missionsV2Flow.data.completed?.status}/${missionsV2Flow.data.afterCompletion?.balance} microXP, ` +
      `records=${missionsV2Flow.data.afterCompletion?.recordRows}`);
    console.log(`V1 flows: fleet=${fleetAccess.selectedOk}/64 selectable blockedTaxis=${fleetAccess.blockedTaxis}; ` +
      `economy=${economyFlow.settlementStatus}/${economyFlow.hudMatched}; companyProfit=${economyFlow.company.profitMinorUnits}; ` +
      `saveExport=${persistence.export.textBytes}B/${persistence.export.sizes.capBytes}B; import=${importResult.imported.ok}; ` +
      `checkpointRow=${importResult.storage.checkpointRowBytes}B; destruction=${destructionFlow.response.status}/${destructionFlow.reset.objectsIntact}`);
    if (warnings.length) console.log(`warnings: ${warnings.length} (first: ${warnings[0].slice(0, 180)})`);
    if (failures.length > 0) {
      for (const failure of failures) console.error(`✗ ${failure}`);
      console.error(`✗ release V2 probe failed (${failures.length} check${failures.length === 1 ? '' : 's'})`);
      await cleanup(1);
      process.exit(1);
    }
    console.log('✓ release V2 probe passed: board/evidence, V2 catalog/contexts/challenges, V1 compatibility and real budgets');
    console.log(`✓ report: ${join('artifacts', 'release-v2.json')}`);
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
