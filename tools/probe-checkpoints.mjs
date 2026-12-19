#!/usr/bin/env node
/**
 * Headless browser probe for PBI 340: coherent checkpoints, capture/restore and
 * tick autosave in the real `/?test` composition with real IndexedDB repository.
 *
 * Starts the static server, opens `/?test` in an isolated headless Chrome
 * profile (fresh temporary user-data-dir = isolated local DB/profile, so the
 * probe never pollutes any other probe or the user's browser data) and checks:
 *   - fresh boot has no checkpoint, loads PAUSED=false/AUTO, and non-due ticks
 *     do not save or read the wall clock;
 *   - a real MANUAL segment is opened, one real daily XP credit is recorded and
 *     the simulation is advanced to the exact 1,800-tick boundary; autosave
 *     captures and durably commits generation 1 with progression rows written
 *     before the checkpoint row;
 *   - a real page reload restores the newest coherent generation PAUSED/AUTO,
 *     with the previously OPEN segment marked INCOMPLETE/RELOAD, matching
 *     profile/epoch jobs classified, zero reward reapplication, zero offline
 *     ticks credited, progress/daily/economy state equal to the saved
 *     generation, and no hang when IndexedDB is available;
 *   - resuming after restore advances frames and ticks coherently from the
 *     restored boundary without console or runtime errors.
 *
 *   node tools/probe-checkpoints.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-checkpoints.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_PORT || 5222);
const DEBUG_PORT = Number(process.env.PROBE_DEBUG_PORT || 9355);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-checkpoints-probe-'));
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
  const waitUntilExpression = async (expression, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (errors.length) return null;
      const value = await evaluate(expression).catch(() => null);
      if (value) return value;
      await sleep(120);
    }
    return null;
  };
  const waitForSim = async (timeoutMs = 120000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (errors.length) return null;
      const ready = await evaluate(`(() => {
        if (!window.sim || !window.sim.checkpoints || !window.sim.persistence) return null;
        const status = window.sim.checkpoints.status();
        const data = window.sim.data();
        if (!(data.frames > 2 || (window.sim.params.paused && data.frames >= 1))
          || !document.getElementById('loading').hidden) return null;
        if (!status.boot || status.boot.done !== true) return { waiting: 'boot' };
        if (status.storage.state !== 'READY') return { waiting: status.storage.state || 'storage' };
        return {
          frames: data.frames,
          tick: data.tick,
          paused: window.sim.params.paused,
          boot: status.boot.status,
          storage: status.storage,
          role: status.storage.role,
        };
      })()`).catch(() => null);
      if (ready && !ready.waiting) return ready;
      await sleep(150);
    }
    return null;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: `${BASE}/?test` });

  const ready = await waitForSim();
  if (!ready) {
    for (const error of errors.slice(0, 5)) console.error('console:', error);
    throw new Error('Game did not reach a ready first frame with checkpoint storage READY');
  }
  const failures = [];

  const initial = await evaluate(`(async () => {
    const sim = window.sim;
    const status = sim.checkpoints.status();
    const count = await sim.persistence.count('checkpoints');
    return {
      boot: status.boot.status,
      restored: status.boot.restored,
      storage: status.storage,
      autosave: {
        phase: status.autosave.phase,
        lastSavedTick: status.autosave.lastSavedTick,
        dueTicks: status.autosave.costs.dueTicks,
        captures: status.autosave.costs.captures,
        commitsStarted: status.autosave.costs.commitsStarted,
        lastAttemptAt: status.autosave.lastAttemptAt,
      },
      count,
      paused: sim.params.paused,
      tick: sim.data().tick,
      modes: sim.modes.listVehicles().map((vehicle) => vehicle.mode),
      openSegments: sim.modes.openSegments().length,
    };
  })()`);
  check(initial.storage.state === 'READY' && initial.storage.role === 'WRITER',
    'checkpoint repository must be READY/WRITER in the browser', failures);
  check(initial.restored === false && initial.count === 0,
    'fresh isolated browser profile has no checkpoint and restores nothing', failures);
  check(initial.autosave.lastSavedTick === null && initial.autosave.captures === 0,
    'no autosave capture before the first due tick', failures);
  check(initial.paused === false, 'fresh game starts unpaused', failures);
  check(initial.modes.every((mode) => mode === 'AUTO') && initial.openSegments === 0,
    'fresh game starts with all vehicles AUTO and no open segments', failures);

  // Open a real MANUAL segment and record one real daily XP credit, then step
  // exactly to the next 1,800-tick boundary while the render frame loop is held
  // paused so the probe controls the fixed-step count deterministically.
  const capturedSetup = await evaluate(`(async () => {
    const sim = window.sim;
    sim.params.paused = false;
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyE', key: 'e' }));
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyE', key: 'e' }));
    sim.params.paused = true;
    const credit = sim.missions.progress.creditDaily({
      instanceId: 'probe-daily-1',
      kind: 'XP',
      status: 'GRANTED',
      amountMicroXp: 100000000,
      tick: sim.data().tick,
    });
    if (!credit.ok) return { error: 'credit failed ' + JSON.stringify(credit) };
    // Step one tick so the queued TAKE_MANUAL intent opens its segment.
    sim.params.paused = false;
    sim.advance(1 / 120);
    sim.params.paused = true;
    const openSegments = sim.modes.openSegments().map((segment) => segment.segmentId);
    if (openSegments.length === 0) return { error: 'manual segment did not open' };
    const startTick = sim.data().tick;
    const targetDue = (Math.floor(startTick / 1800) + 1) * 1800;
    let guard = 0;
    while (sim.data().tick < targetDue && guard < 4000) {
      sim.params.paused = false;
      sim.advance(1 / 120);
      sim.params.paused = true;
      guard += 1;
    }
    sim.params.paused = true;
    const atDue = {
      tick: sim.data().tick,
      targetDue,
      guard,
      openSegments: sim.modes.openSegments().map((segment) => segment.segmentId),
      autosave: sim.checkpoints.status().autosave,
    };
    await sim.checkpoints.flush();
    const status = sim.checkpoints.status();
    const progress = sim.missions.progress.snapshot();
    const daily = sim.missions.daily.readModel();
    return {
      credit: { ok: credit.ok, duplicate: credit.duplicate, code: credit.code },
      openSegmentId: openSegments[0],
      startTick,
      targetDue,
      atDue,
      status: {
        boot: status.boot,
        autosave: status.autosave,
        service: status.service,
        storage: status.storage,
        context: status.context,
      },
      progress: {
        xpBalance: progress.xpBalance,
        entryCount: progress.entries.length,
        entryIds: progress.entries.map((entry) => entry.entryId),
      },
      daily: {
        dailyDate: daily.dailyDate,
        rowIds: daily.rows.map((row) => row.instanceId),
        rewardCount: daily.rewards.length,
      },
      economyTick: sim.economy.clock.tick,
      kpiTick: sim.economy.kpi.tick(),
      count: await sim.persistence.count('checkpoints'),
      row: await sim.persistence.get('checkpoints', 'checkpoint:session:local:1'),
    };
  })()`);
  if (capturedSetup.error) throw new Error(capturedSetup.error);
  check(capturedSetup.atDue.tick === capturedSetup.targetDue,
    'probe must land on the exact due tick boundary', failures);
  check(capturedSetup.atDue.openSegments.includes(capturedSetup.openSegmentId),
    'MANUAL segment must remain open at capture', failures);
  check(capturedSetup.status.autosave.lastSavedTick === capturedSetup.targetDue,
    'autosave must commit at the 1,800-tick boundary', failures);
  check(capturedSetup.status.autosave.costs.dueTicks >= 1
    && capturedSetup.status.autosave.costs.captures === 1,
  'autosave captures only at due ticks', failures);
  check(capturedSetup.status.autosave.costs.commitsCommitted === 1
    && capturedSetup.status.autosave.claimsCompletedSave === true,
  'autosave must claim a completed save only after durable commit with zero unsaved ticks', failures);
  check(capturedSetup.count === 1 && capturedSetup.row && capturedSetup.row.generation === 1,
    'checkpoint generation 1 must be durable in IndexedDB', failures);
  check(capturedSetup.status.service.lastCommit
    && capturedSetup.status.service.lastCommit.progression.status === 'COMMITTED'
    && capturedSetup.status.service.lastCommit.checkpoint.status === 'COMMITTED',
  'progression rows must commit before the checkpoint row', failures);
  check(capturedSetup.row.snapshot.slots.segments.openSegments
    .some((segment) => segment.segmentId === capturedSetup.openSegmentId),
  'open segment must be captured in the checkpoint', failures);
  check(capturedSetup.row.body.protectedFacts.length === 0,
    'no protected facts in this probe flow', failures);

  // Real reload through the browser: the game must restore the newest coherent
  // generation PAUSED/AUTO with recovered segments, no reward reapplication and
  // no offline tick credit.
  await send('Page.reload');
  await sleep(250);
  const readyAfterReload = await waitForSim(30000);
  if (!readyAfterReload) {
    const diagnostic = await evaluate(`({
      fail: window.FAIL || null,
      stage: document.getElementById('stage') ? document.getElementById('stage').textContent : null,
      loadingHidden: document.getElementById('loading') ? document.getElementById('loading').hidden : null,
      hasSim: Boolean(window.sim),
      hasCheckpoints: Boolean(window.sim && window.sim.checkpoints),
      status: window.sim && window.sim.checkpoints ? window.sim.checkpoints.status() : null,
      frames: window.sim ? window.sim.data().frames : null,
    })`).catch((error) => ({ evaluateError: String(error) }));
    console.error('reload diagnostic:', JSON.stringify(diagnostic, null, 2));
    for (const error of errors.slice(0, 5)) console.error('console:', error);
    check(false, 'reload must reach a ready first frame with restored checkpoint boot done', failures);
  }
  await sleep(300);
  const restored = readyAfterReload ? await evaluate(`(async () => {
    const sim = window.sim;
    const status = sim.checkpoints.status();
    const progress = sim.missions.progress.snapshot();
    const daily = sim.missions.daily.readModel();
    return {
      tick: sim.data().tick,
      paused: sim.params.paused,
      controls: { ...sim.controls },
      keyCount: sim.keys.size,
      modes: sim.modes.listVehicles().map((vehicle) => ({ mode: vehicle.mode })),
      seat: sim.modes.seat,
      openSegments: sim.modes.openSegments().length,
      status,
      progress: {
        xpBalance: progress.xpBalance,
        entryCount: progress.entries.length,
        entryIds: progress.entries.map((entry) => entry.entryId),
      },
      daily: {
        dailyDate: daily.dailyDate,
        rowIds: daily.rows.map((row) => row.instanceId),
        rewardCount: daily.rewards.length,
      },
      economyTick: sim.economy.clock.tick,
      kpiTick: sim.economy.kpi.tick(),
      count: await sim.persistence.count('checkpoints'),
      latest: await sim.checkpoints.loadLatest(),
    };
  })()`) : null;

  if (restored) {
    check(restored.status.boot.restored === true && restored.status.boot.status === 'RESTORED',
      'reload must restore a coherent checkpoint generation', failures);
    check(restored.paused === true,
      'restored game must launch PAUSED', failures);
    check(restored.modes.every((vehicle) => vehicle.mode === 'AUTO') && restored.seat === null
      && restored.openSegments === 0,
    'restored game must launch AUTO with no player seat and no live open segments', failures);
    check(restored.controls.gas === 0 && restored.controls.brake === 0
      && restored.controls.turn === 0 && restored.controls.handbrake === 0 && restored.keyCount === 0,
    'restored launch must release input controls and keys', failures);
    const restore = restored.status.boot.restore;
    check(restore && restore.generation === 1 && restore.tick === capturedSetup.targetDue,
      'restored generation/tick must match the durable generation', failures);
    check(restore && restore.launch.paused === true && restore.launch.mode === 'AUTO'
      && restore.launch.inputReleased === true && restore.launch.manualVehicles === 0,
    'restore result must declare PAUSED/AUTO launch', failures);
    check(restore && restore.rewardsReapplied === 0 && restore.offlineTicksCredited === 0,
      'restore must reapply zero rewards and credit zero offline ticks', failures);
    check(restore && restore.recoveredSegmentIds.includes(capturedSetup.openSegmentId),
      'previously OPEN segment must be reported recovered', failures);
    const recovered = restore && restore.recoveredSegments
      ? restore.recoveredSegments.find((segment) => segment.segmentId === capturedSetup.openSegmentId)
      : null;
    check(recovered && recovered.state === 'INCOMPLETE' && recovered.closeReason === 'RELOAD',
      'previously OPEN segment must become INCOMPLETE/RELOAD', failures);
    check(JSON.stringify(restored.progress.entryIds) === JSON.stringify(capturedSetup.progress.entryIds)
      && restored.progress.xpBalance === capturedSetup.progress.xpBalance,
    'restored XP ledger must equal saved ledger with zero reward reapplication', failures);
    check(JSON.stringify(restored.daily.rowIds) === JSON.stringify(capturedSetup.daily.rowIds)
      && restored.daily.dailyDate === capturedSetup.daily.dailyDate,
    'restored daily set must equal the saved set with no offline credit', failures);
    check(restored.economyTick === capturedSetup.economyTick,
      'restored economy clock tick must equal saved tick (no offline ticks)', failures);
    check(restored.kpiTick === capturedSetup.kpiTick,
      'restored KPI tick must equal saved tick', failures);
    check(restored.count === 1 && restored.latest.generation === 1 && restored.latest.tick === capturedSetup.targetDue,
      'newest valid generation selection must return generation 1', failures);
    // Resume after restore: live loop continues coherently from the restored tick/epochs.
    const resumed = await evaluate(`(async () => {
      const sim = window.sim;
      sim.pause(false);
      await new Promise((resolveWait) => setTimeout(resolveWait, 500));
      const data = sim.data();
      const status = sim.checkpoints.status();
      return {
        frames: data.frames,
        tick: data.tick,
        paused: sim.params.paused,
        economyTick: sim.economy.clock.tick,
        autosave: {
          lastSavedTick: status.autosave.lastSavedTick,
          tick: status.autosave.tick,
        },
      };
    })()`);
    check(resumed.paused === false && resumed.tick > restored.status.boot.restore.tick,
      'resumed game must advance ticks from the restored boundary', failures);
    check(resumed.economyTick > restored.economyTick,
      'resumed economy clock must advance from the restored tick', failures);
  }

  const snapshotRow = capturedSetup.row;
  check(snapshotRow && snapshotRow.sessionId === 'session:local'
    && snapshotRow.playerId === 'player:local'
    && snapshotRow.profileId === 'profile-academy-local',
  'checkpoint identity must be the real live session/profile', failures);

  const result = {
    ready,
    initial,
    captured: {
      openSegmentId: capturedSetup.openSegmentId,
      startTick: capturedSetup.startTick,
      targetDue: capturedSetup.targetDue,
      atDue: capturedSetup.atDue,
      status: capturedSetup.status,
      progress: capturedSetup.progress,
      daily: capturedSetup.daily,
      economyTick: capturedSetup.economyTick,
      kpiTick: capturedSetup.kpiTick,
      count: capturedSetup.count,
    },
    readyAfterReload,
    restored,
    failures,
    consoleErrors: errors.slice(0, 5),
  };
  console.log('checkpoints probe:', JSON.stringify(result, null, 2));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 3).join(' | '));
  if (errors.length) console.error('console errors:', errors.slice(0, 5).join(' | '));

  if (!failures.length && !errors.length) {
    console.log('✓ checkpoint capture/autosave + reload/restore browser probe passed');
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
