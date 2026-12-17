#!/usr/bin/env node
/**
 * Headless browser probe for the actor traffic rendering adapter (PBI 312).
 *
 * Starts the static server, opens `/?test` in headless Chrome via the DevTools
 * protocol and verifies the live composition:
 *   - authoritative 24 taxis + 40 civilians are the single source rendered
 *     through the 15 x 112 instanced batches (no ambient lane simulation runs,
 *     compatibility view/HUD entries match live actor positions);
 *   - low quality changes presentation (lower LOD + contact-only FX) without
 *     changing actors, fleet counts or the derived view;
 *   - race rivals stay race-owned, visible/functional during a race, and are
 *     never counted in the fleet or mixed into fleet traffic entries;
 *   - ticks/rendering continue with zero console/shader errors.
 *
 *   node tools/probe-traffic-adapter.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-traffic-adapter.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_PORT || 5212);
const DEBUG_PORT = Number(process.env.PROBE_DEBUG_PORT || 9345);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-traffic-adapter-probe-'));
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

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: `${BASE}/?test` });

  const deadline = Date.now() + 120000;
  let ready = null;
  while (Date.now() < deadline) {
    if (errors.length) break;
    ready = await evaluate(`(() => {
      if (!window.sim || !window.sim.fleetActors || !window.sim.trafficAdapter) return null;
      const data = window.sim.data();
      if (!(data.frames > 2) || !document.getElementById('loading').hidden || data.tick < 12) return null;
      return { frames: data.frames, tick: data.tick, fleet: data.fleet };
    })()`).catch(() => null);
    if (ready) break;
    await sleep(200);
  }
  if (!ready) {
    for (const error of errors.slice(0, 5)) console.error('console:', error);
    throw new Error('Game did not reach a ready first frame with the traffic adapter');
  }

  const failures = [];

  // 1. Authoritative single source rendered into the 15 x 112 instanced pool.
  const initial = await evaluate(`(() => {
    const sim = window.sim;
    const life = sim.life;
    const adapter = sim.trafficAdapter;
    const fleet = sim.fleetActors;
    const data = sim.data();
    const stats = life.stats();
    const adapterStats = adapter.stats();
    const actors = fleet.list();
    const actorById = new Map(actors.map((actor) => [actor.vehicleId, actor]));
    const entries = life.traffic;
    const batches = [];
    life.root.traverse((object) => {
      if (!object.isInstancedMesh) return;
      batches.push({
        capacity: object.instanceMatrix?.count ?? 0,
        count: object.count,
        visible: object.visible,
        isFleetPool: object.instanceMatrix?.count === 112,
      });
    });
    const fleetPool = batches.filter((batch) => batch.isFleetPool);
    const rivalGroups = life.rivals.map((group) => ({
      name: group.name,
      visible: group.visible,
      meshCount: group.children[0]?.count ?? null,
    }));
    return {
      counts: fleet.counts(),
      dataFleet: data.fleet,
      dataTraffic: data.traffic,
      trafficSource: data.trafficSource,
      trafficDrawn: data.trafficDrawn,
      trafficPresentation: data.trafficPresentation,
      source: stats.source,
      fallback: stats.fallback,
      adapterStats,
      rivalStats: stats.rivals,
      rivalGroups,
      raceMode: sim.race.mode,
      raceAiCount: sim.race.ai.length,
      fleetPoolCount: fleetPool.length,
      fleetPoolCapacities: fleetPool.map((batch) => batch.capacity),
      fleetPoolTotalCapacity: fleetPool.reduce((sum, batch) => sum + batch.capacity, 0),
      fleetBatchCountSum: fleetPool.reduce((sum, batch) => sum + batch.count, 0),
      visiblePoolBatches: fleetPool.filter((batch) => batch.visible && batch.count > 0).length,
      entries: entries.length,
      entriesAllFromFleet: entries.every((entry) => entry.source === 'fleet-actor' && actorById.has(entry.vehicleId)),
      entriesMatchActors: entries.every((entry) => {
        const actor = actorById.get(entry.vehicleId);
        return actor
          && Math.abs(entry.x - actor.x) < 1e-9
          && Math.abs(entry.z - actor.z) < 1e-9
          && Math.abs(entry.speed - actor.speedMps) < 1e-9
          && entry.driverKind === actor.driverKind
          && entry.classId === actor.classId;
      }),
      entriesUnique: new Set(entries.map((entry) => entry.vehicleId)).size === entries.length,
      entriesWithinCull: entries.every((entry) => Math.hypot(entry.x - sim.camera.position.x, entry.z - sim.camera.position.z) <= 221.0001),
      sameArrayAsUi: sim.ui.vehicles === life.traffic,
      uiVehicleCount: sim.ui.vehicles.length,
      actorCount: actors.length,
      actorTaxis: actors.filter((actor) => actor.driverKind === 'TAXI').length,
      actorCivilians: actors.filter((actor) => actor.driverKind === 'CIVILIAN').length,
      sampleActorIds: actors.slice(0, 3).map((actor) => actor.vehicleId),
    };
  })()`);
  check(initial.counts.taxis === 24 && initial.counts.civilians === 40 && initial.counts.vehicles === 64,
    'fleet must keep 24 taxis + 40 civilians (64 actors)', failures);
  check(initial.actorCount === 64 && initial.actorTaxis === 24 && initial.actorCivilians === 40,
    'authoritative actor list must expose 24 taxis + 40 civilians', failures);
  check(initial.source === 'actors' && initial.trafficSource === 'actors' && initial.adapterStats.source === 'actors',
    'traffic presentation source must be authoritative actors', failures);
  check(initial.fallback.active === false && initial.fallback.steps === 0
    && initial.fallback.lanes === 0 && initial.fallback.cars === 0,
  'authoritative mode must not run or initialize the ambient fallback simulation', failures);
  check(initial.fleetPoolCount === 15 && initial.fleetPoolTotalCapacity === 15 * 112,
    'traffic adapter must reuse 15 instanced batches x 112 capacity', failures);
  check(initial.fleetBatchCountSum === initial.adapterStats.rendered && initial.adapterStats.rendered > 0,
    'instanced batch instance count must equal the planned fleet draw count', failures);
  check(initial.visiblePoolBatches > 0, 'at least one instanced fleet batch must be visible', failures);
  check(initial.adapterStats.mode === 'full' && initial.trafficPresentation === 'full',
    'default quality must use full presentation', failures);
  check(initial.adapterStats.actors === 64 && initial.adapterStats.taxis === 24 && initial.adapterStats.civilians === 40,
    'adapter stats must report the 24+40 fleet population', failures);
  check(initial.adapterStats.rendered <= initial.adapterStats.actors
    && initial.adapterStats.batchesUsed >= 1 && initial.adapterStats.batchesUsed <= 15,
  'adapter draw count/batch usage must stay within the actor population and 15 batches', failures);
  check(initial.entries > 0 && initial.entries <= 64 && initial.entries === initial.adapterStats.trafficVisible,
    'derived near-camera view must contain a realistic subset of the fleet', failures);
  check(initial.entriesAllFromFleet && initial.entriesMatchActors && initial.entriesUnique && initial.entriesWithinCull,
    'derived traffic entries must match authoritative actor positions/identities within 221 m', failures);
  check(initial.sameArrayAsUi && initial.uiVehicleCount === initial.entries,
    'HUD/minimap vehicles must use the same derived actor view', failures);
  check(initial.dataTraffic === initial.entries
    && initial.trafficDrawn === initial.adapterStats.rendered
    && initial.trafficSource === 'actors',
  'sim.data() must expose the derived traffic count and drawn actor instances', failures);
  check(initial.rivalGroups.length === 3 && initial.rivalStats.total === 3 && initial.rivalStats.visible === 0
    && initial.raceMode === 'free' && initial.raceAiCount === 0,
  'race rivals must stay separate from the fleet in free drive', failures);

  // Pause the host loop and drive exact 120 Hz ticks through the real composition.
  await evaluate(`(() => {
    window.sim.params.paused = true;
    window.sim.keys.clear();
    window.__trafficProbe = {
      drive(n) {
        for (let i = 0; i < n; i += 1) window.sim.advance(1 / 120);
      },
      sync(dt = 0) {
        window.sim.sync(dt);
      },
      stable(value) {
        if (value === null || typeof value !== 'object') return JSON.stringify(value);
        if (Array.isArray(value)) return '[' + value.map((item) => this.stable(item)).join(',') + ']';
        return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + this.stable(value[key])).join(',') + '}';
      },
    };
  })()`);

  // 2. Fixed-tick derived view follows the authoritative actors and no fallback runs.
  const live = await evaluate(`(() => {
    const sim = window.sim;
    const life = sim.life;
    const fleet = sim.fleetActors;
    const drive = (n) => window.__trafficProbe.drive(n);
    const beforeTick = fleet.tick;
    const before = new Map(fleet.list().map((actor) => [actor.vehicleId, { x: actor.x, z: actor.z, tick: actor.tick, speedMps: actor.speedMps }]));
    drive(12);
    const afterActors = fleet.list();
    const afterById = new Map(afterActors.map((actor) => [actor.vehicleId, actor]));
    const entries = life.traffic;
    const entriesMatch = entries.every((entry) => {
      const actor = afterById.get(entry.vehicleId);
      return actor && Math.abs(entry.x - actor.x) < 1e-9 && Math.abs(entry.z - actor.z) < 1e-9;
    });
    const movedCount = afterActors.filter((actor) => {
      const previous = before.get(actor.vehicleId);
      return previous && (Math.abs(actor.x - previous.x) > 1e-7 || Math.abs(actor.z - previous.z) > 1e-7);
    }).length;
    const stats = life.stats();
    return {
      beforeTick,
      afterTick: fleet.tick,
      tickAdvanced: fleet.tick > beforeTick,
      movedCount,
      entriesMatch,
      entryCount: entries.length,
      source: stats.source,
      fallback: stats.fallback,
      adapterSource: sim.trafficAdapter.stats().source,
      adapterActors: sim.trafficAdapter.stats().actors,
    };
  })()`);
  check(live.tickAdvanced === true && live.movedCount > 0,
    'authoritative actors must keep advancing on fixed 120 Hz ticks', failures);
  check(live.entriesMatch === true && live.entryCount > 0,
    'derived near-camera view must follow authoritative actor positions after fixed ticks', failures);
  check(live.source === 'actors' && live.adapterSource === 'actors'
    && live.fallback.active === false && live.fallback.steps === 0 && live.adapterActors === 64,
  'fixed-tick view refresh must not start a second ambient simulation', failures);

  // 3. Low quality reduces LOD/FX presentation only; actors and derived view stay identical.
  const quality = await evaluate(`(() => {
    const sim = window.sim;
    const life = sim.life;
    const adapter = sim.trafficAdapter;
    const fleet = sim.fleetActors;
    const sync = () => sim.sync(0);
    const actorFingerprint = () => window.__trafficProbe.stable(fleet.list().map((actor) => ({
      vehicleId: actor.vehicleId,
      incarnation: actor.incarnation,
      tick: actor.tick,
      x: actor.x,
      z: actor.z,
      yaw: actor.yaw,
      speedMps: actor.speedMps,
      laneId: actor.laneId,
      controlMode: actor.controlMode,
      appliedProfileVersion: actor.appliedProfileVersion,
      routePath: actor.route ? actor.route.path : null,
      decision: actor.decision,
    })));
    const viewFingerprint = () => window.__trafficProbe.stable(life.traffic.map((entry) => ({
      vehicleId: entry.vehicleId,
      x: entry.x,
      z: entry.z,
      yaw: entry.yaw,
      speed: entry.speed,
      driverKind: entry.driverKind,
      classId: entry.classId,
      source: entry.source,
    })));
    const meshCounts = () => {
      const counts = [];
      life.root.traverse((object) => {
        if (object.isInstancedMesh && object.instanceMatrix?.count === 112) counts.push(object.count);
      });
      return { counts, total: counts.reduce((sum, value) => sum + value, 0) };
    };
    sim.params.quality = 0;
    sync();
    const fullStats = adapter.stats();
    const fullActors = actorFingerprint();
    const fullView = viewFingerprint();
    const fullMesh = meshCounts();
    const fullFleet = fleet.counts();
    sim.params.quality = 3;
    sync();
    const lowStats = adapter.stats();
    const lowActors = actorFingerprint();
    const lowView = viewFingerprint();
    const lowMesh = meshCounts();
    const lowFleet = fleet.counts();
    const lowData = sim.data();
    const lowLife = life.stats();
    sim.params.quality = 0;
    sync();
    const restoredStats = adapter.stats();
    return {
      fullStats,
      lowStats,
      restoredMode: restoredStats.mode,
      restoredRendered: restoredStats.rendered,
      actorsSame: fullActors === lowActors,
      viewSame: fullView === lowView,
      fleetSame: window.__trafficProbe.stable(fullFleet) === window.__trafficProbe.stable(lowFleet),
      fullFleet,
      lowFleet,
      fullMesh,
      lowMesh,
      lowDataPresentation: lowData.trafficPresentation,
      lowDataDrawn: lowData.trafficDrawn,
      lowSource: lowLife.source,
      lowFallback: lowLife.fallback,
    };
  })()`);
  check(quality.lowStats.mode === 'low' && quality.restoredMode === 'full',
    'quality preset 3 must select low presentation and restore full presentation', failures);
  check(quality.lowStats.source === 'actors' && quality.lowSource === 'actors'
    && quality.lowFallback.active === false && quality.lowFallback.steps === 0,
  'low presentation must keep the authoritative source without fallback simulation', failures);
  check(quality.lowStats.actors === 64 && quality.lowStats.taxis === 24 && quality.lowStats.civilians === 40
    && quality.lowStats.near === quality.fullStats.near
    && quality.lowStats.rendered === quality.fullStats.rendered && quality.lowStats.rendered > 0,
  'low presentation must keep the same actor population, near view and draw count', failures);
  check(quality.lowStats.lodCounts[2] <= quality.fullStats.lodCounts[2]
    && (quality.lowStats.lodCounts[0] + quality.lowStats.lodCounts[1] * 2 + quality.lowStats.lodCounts[2] * 3)
      <= (quality.fullStats.lodCounts[0] + quality.fullStats.lodCounts[1] * 2 + quality.fullStats.lodCounts[2] * 3),
  'low presentation must select equal or lower LODs', failures);
  check(quality.lowStats.fxFull === 0 && quality.lowStats.fxContact <= quality.fullStats.fxFull,
    'low presentation must reduce lens flare/subset FX presentation', failures);
  check(quality.actorsSame === true && quality.viewSame === true
    && quality.fleetSame === true && JSON.stringify(quality.fullFleet) === JSON.stringify(quality.lowFleet),
  'low quality must not mutate authoritative actors, fleet counts or the derived view', failures);
  check(quality.lowMesh.total === quality.lowStats.rendered
    && quality.fullMesh.total === quality.fullStats.rendered
    && quality.lowDataPresentation === 'low'
    && quality.lowDataDrawn === quality.lowStats.rendered,
  'instanced pool counts and sim.data() must reflect the low presentation draw plan', failures);

  // 4. Race rivals remain race-owned, functional and excluded from fleet counts/entries.
  const race = await evaluate(`(() => {
    const sim = window.sim;
    const life = sim.life;
    const fleet = sim.fleetActors;
    const adapter = sim.trafficAdapter;
    sim.action('race');
    sim.params.paused = true;
    sim.keys.clear();
    window.__trafficProbe.drive(440);
    sim.sync(1 / 120);
    const race0 = sim.race;
    const ai0 = race0.ai.map((entry) => ({ active: entry.active, s: entry.s, x: entry.x, z: entry.z, speed: entry.speed }));
    const time0 = race0.time;
    const progress0 = race0.progress;
    const stats = life.stats();
    const adapterStats = adapter.stats();
    const rivalGroups = life.rivals.map((group) => ({
      name: group.name,
      visible: group.visible,
      meshCount: group.children[0]?.count ?? null,
      x: group.position.x,
      z: group.position.z,
    }));
    const actors = fleet.list();
    const actorIds = new Set(actors.map((actor) => actor.vehicleId));
    const rivalNames = life.rivals.map((group) => group.name);
    const entries = life.traffic;
    const raceAiIds = race0.ai.map((entry, index) => entry.vehicleId ?? null);
    const rivalOverlap = race0.ai.some((entry, index) => actorIds.has(entry.vehicleId ?? rivalNames[index]));
    const result0 = {
      raceMode: race0.mode,
      raceTime: time0,
      raceProgress: progress0,
      raceRank: race0.rank,
      raceAiCount: race0.ai.length,
      raceAiActive: race0.ai.filter((entry) => entry.active).length,
      raceAiMoving: race0.ai.filter((entry) => entry.speed > 0.5).length,
      raceAiS: ai0.map((entry) => entry.s),
      rivalGroups,
      rivalStats: stats.rivals,
      fleetCounts: fleet.counts(),
      adapterActors: adapterStats.actors,
      adapterTaxis: adapterStats.taxis,
      adapterCivilians: adapterStats.civilians,
      adapterSource: adapterStats.source,
      source: stats.source,
      fallback: stats.fallback,
      entriesAllFromFleet: entries.every((entry) => entry.source === 'fleet-actor' && actorIds.has(entry.vehicleId)),
      entriesContainRivalNames: entries.some((entry) => rivalNames.includes(entry.vehicleId)),
      rivalOverlap,
      anyFleetMatchesRival: actors.some((actor) => rivalNames.includes(actor.vehicleId)),
      rowCount: actors.length,
      raceAiIds,
    };
    window.__trafficProbe.drive(60);
    sim.sync(1 / 120);
    const race1 = sim.race;
    return {
      before: result0,
      after: {
        raceMode: race1.mode,
        raceTime: race1.time,
        raceProgress: race1.progress,
        raceRank: race1.rank,
        raceAiS: race1.ai.map((entry) => entry.s),
        raceAiX: race1.ai.map((entry) => entry.x),
        raceAiZ: race1.ai.map((entry) => entry.z),
        rivalVisible: life.stats().rivals.visible,
        fleetCounts: fleet.counts(),
        adapterActors: adapter.stats().actors,
        entriesAllFromFleet: life.traffic.every((entry) => entry.source === 'fleet-actor' && actorIds.has(entry.vehicleId)),
        fallbackSteps: life.stats().fallback.steps,
      },
    };
  })()`);
  check(race.before.raceMode !== 'free' && race.after.raceMode !== 'free',
    'race must remain active while checking race rivals', failures);
  check(race.before.raceAiCount === 3 && race.before.raceAiActive === 3 && race.before.raceAiMoving > 0,
    'race must keep three race-owned active/functional AI rivals', failures);
  check(race.before.rivalGroups.length === 3
    && race.before.rivalGroups.every((group) => group.visible && group.meshCount === 1)
    && race.after.rivalVisible === 3,
  'race rivals must stay visible with their separate one-car batches', failures);
  check(race.before.rivalStats.total === 3 && race.before.rivalStats.visible === 3,
    'traffic stats must report race rivals separately', failures);
  check(race.after.raceTime > race.before.raceTime
    && race.after.raceAiS.some((value, index) => value > race.before.raceAiS[index]),
  'race rivals must keep advancing during the race', failures);
  check(race.before.fleetCounts.taxis === 24 && race.before.fleetCounts.civilians === 40
    && race.before.fleetCounts.vehicles === 64
    && race.after.fleetCounts.vehicles === 64
    && race.before.adapterActors === 64 && race.before.adapterTaxis === 24
    && race.before.adapterCivilians === 40 && race.after.adapterActors === 64,
  'race rivals must never be counted in the fleet population or adapter actor stats', failures);
  check(race.before.source === 'actors' && race.before.adapterSource === 'actors'
    && race.before.fallback.active === false && race.before.fallback.steps === 0
    && race.after.fallbackSteps === 0,
  'race must keep the authoritative traffic source without starting ambient fallback', failures);
  check(race.before.entriesAllFromFleet && race.before.entriesContainRivalNames === false
    && race.before.rivalOverlap === false && race.before.anyFleetMatchesRival === false
    && race.after.entriesAllFromFleet === true,
  'fleet traffic entries and actor lists must exclude race rivals', failures);

  // Resume host loop and verify frames still advance with no console errors.
  await evaluate(`(() => {
    if (window.sim.race.mode !== 'free') window.sim.action('free');
    window.sim.params.paused = false;
  })()`);
  await sleep(400);
  const finalState = await evaluate(`(() => ({
    frames: window.sim.data().frames,
    tick: window.sim.data().tick,
    paused: window.sim.params.paused,
    source: window.sim.life.stats().source,
    adapterSource: window.sim.trafficAdapter.stats().source,
    fallbackSteps: window.sim.life.stats().fallback.steps,
  }))()`);
  const openedFrames = ready.frames;
  check(finalState.frames > openedFrames && finalState.paused === false,
    'app must keep advancing frames after the traffic adapter probe', failures);
  check(finalState.source === 'actors' && finalState.adapterSource === 'actors' && finalState.fallbackSteps === 0,
    'live frame loop must stay on the authoritative actor source', failures);

  const result = {
    ready,
    initial: {
      counts: initial.counts,
      source: initial.source,
      fallback: initial.fallback,
      adapter: {
        actors: initial.adapterStats.actors,
        taxis: initial.adapterStats.taxis,
        civilians: initial.adapterStats.civilians,
        near: initial.adapterStats.near,
        rendered: initial.adapterStats.rendered,
        lodCounts: initial.adapterStats.lodCounts,
        batchesUsed: initial.adapterStats.batchesUsed,
        mode: initial.adapterStats.mode,
      },
      entries: initial.entries,
      fleetPoolCount: initial.fleetPoolCount,
      visiblePoolBatches: initial.visiblePoolBatches,
    },
    live,
    quality: {
      full: {
        near: quality.fullStats.near,
        rendered: quality.fullStats.rendered,
        lodCounts: quality.fullStats.lodCounts,
        fxFull: quality.fullStats.fxFull,
        fxContact: quality.fullStats.fxContact,
      },
      low: {
        near: quality.lowStats.near,
        rendered: quality.lowStats.rendered,
        lodCounts: quality.lowStats.lodCounts,
        fxFull: quality.lowStats.fxFull,
        fxContact: quality.lowStats.fxContact,
      },
      actorsSame: quality.actorsSame,
      viewSame: quality.viewSame,
      fleetSame: quality.fleetSame,
    },
    race: {
      mode: race.before.raceMode,
      aiCount: race.before.raceAiCount,
      rivalsVisible: race.before.rivalStats.visible,
      fleetCounts: race.before.fleetCounts,
      adapterActors: race.before.adapterActors,
      rivalOverlap: race.before.rivalOverlap,
    },
    finalState,
    failures,
  };
  console.log('traffic adapter probe:', JSON.stringify(result, null, 2));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 3).join(' | '));
  if (errors.length) console.error('console errors:', errors.slice(0, 5).join(' | '));

  if (!failures.length && !errors.length) {
    console.log('✓ actor traffic adapter browser probe passed');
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
