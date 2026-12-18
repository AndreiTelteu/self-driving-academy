#!/usr/bin/env node
/**
 * Headless browser probe for the autonomous taxi route follower (PBI 320).
 *
 * Boots the real app in `/?test` (first frame, no console/shader errors), then
 * dynamically imports the served ES modules directly in the page and runs one
 * complete deterministic taxi ride through the real stack:
 *   ride demand -> dispatcher claim -> ride FSM begin -> taxi-autopilot
 *   assignRide -> lane/TURN/connector route following -> STOP rule stop & dwell
 *   -> real pickup anchor stop/dwell (360 ticks) -> dropoff route from the
 *   current lane -> real dropoff anchor stop/dwell (360 ticks) -> terminal
 *   COMPLETED with exact claim release -> ambient route resume.
 *
 * It also asserts physical continuity (no teleport), anchor stop tolerance
 * 0.01 m, dwell completion only after 360 intervals, STOP line held before the
 * line, frozen bounded read model and the untouched race/demo autopilot helper.
 *
 *   node tools/probe-taxi-autopilot.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-taxi-autopilot.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_PORT || 5210);
const DEBUG_PORT = Number(process.env.PROBE_DEBUG_PORT || 9343);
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

const PAGE_SCENARIO = `(async () => {
  const { createTaxiAutopilot } = await import('/src/sim/autonomy/taxi-autopilot.js');
  const { STOP_LINE_KINDS } = await import('/src/sim/autonomy/stop-rules.js');
  const { createServiceZones, pointInServiceZone } = await import('/src/sim/service-zones.js');
  const { createFleetRegistry, fleetVehicleId } = await import('/src/sim/fleet-registry.js');
  const { createRideDemand } = await import('/src/sim/ride-demand.js');
  const { createDispatcher } = await import('/src/sim/dispatcher.js');
  const { createRideFsm } = await import('/src/sim/ride-fsm.js');
  const { pursue } = await import('/src/sim/autopilot.js');

  function arcPoints(cx, cz, radius, startDeg, endDeg, segments) {
    const points = [];
    for (let i = 0; i <= segments; i += 1) {
      const angle = (startDeg + ((endDeg - startDeg) * i) / segments) * Math.PI / 180;
      points.push([Number((cx + radius * Math.cos(angle)).toFixed(6)), 0, Number((cz + radius * Math.sin(angle)).toFixed(6))]);
    }
    return points;
  }
  function lane(id, start, end) {
    return { id, access: ['CIVIL', 'TAXI'], category: 'urban', speedLimitMps: 10, points: [start, end], leftNeighborId: null, rightNeighborId: null };
  }
  function authoredZone(zoneId, kind, laneId, anchorPoint, polygon) {
    return { zoneId, kind, access: ['TAXI'], polygon, laneIds: [laneId], anchor: { point: anchorPoint, laneId } };
  }
  const map = {
    schemaVersion: 'autonomy-map-v1',
    mapId: 'probe-taxi-loop',
    units: 'SI',
    lanes: [
      lane('B', [10, 0, 0], [50, 0, 0]),
      lane('R', [60, 0, 10], [60, 0, 50]),
      lane('T', [50, 0, 60], [10, 0, 60]),
      lane('L', [0, 0, 50], [0, 0, 10]),
    ],
    intersections: [
      { id: 'I_BR', center: [50, 0, 10] },
      { id: 'I_RT', center: [50, 0, 50] },
      { id: 'I_TL', center: [10, 0, 50] },
      { id: 'I_LB', center: [10, 0, 10] },
    ],
    connections: [
      { from: 'B', to: 'R', kind: 'TURN', intersectionId: 'I_BR', movement: { id: 'm_BR', points: arcPoints(50, 10, 10, -90, 0, 8) } },
      { from: 'R', to: 'T', kind: 'TURN', intersectionId: 'I_RT', movement: { id: 'm_RT', points: arcPoints(50, 50, 10, 0, 90, 8) } },
      { from: 'T', to: 'L', kind: 'TURN', intersectionId: 'I_TL', movement: { id: 'm_TL', points: arcPoints(10, 50, 10, 90, 180, 8) } },
      { from: 'L', to: 'B', kind: 'TURN', intersectionId: 'I_LB', movement: { id: 'm_LB', points: arcPoints(10, 10, 10, 180, 270, 8) } },
    ],
    serviceZones: [],
  };
  const pickupZoneId = 'zone:probe:pickup-b';
  const dropoffZoneId = 'zone:probe:dropoff-t';
  const zones = createServiceZones({
    map,
    worldBounds: { minX: -10, maxX: 70, minZ: -10, maxZ: 70 },
    zones: [
      authoredZone(pickupZoneId, 'PICKUP', 'B', [25, 0, 0], [[22, -1.6], [28, -1.6], [28, 1.6], [22, 1.6]]),
      authoredZone(dropoffZoneId, 'DROPOFF', 'T', [30, 0, 60], [[27, 58.4], [33, 58.4], [33, 61.6], [27, 61.6]]),
    ],
  });
  const sessionId = 'session-probe-taxi-autopilot';
  const namespace = 'probe-taxi-autopilot';
  const taxiId = fleetVehicleId(namespace, 'TAXI', 1);
  const registry = createFleetRegistry({
    schemaVersion: 1, units: 'SI', sessionId, worldEpoch: 0,
    scenarioId: 'probe-taxi-scenario', seed: 320320, namespace,
    taxiCount: 20, civilianCount: 20,
    profile: { profileId: 'probe-taxi-profile', versionId: 'v1' },
  });
  const demand = createRideDemand({
    schemaVersion: 1, units: 'SI', scenarioId: 'probe-taxi-scenario',
    domainId: 'probe-taxi-domain', seed: 320320, namespace,
    windows: [{ windowId: 'w1', startTick: 0, endTick: 120, demandLevel: 'NORMAL', requestCount: 1, originZoneId: pickupZoneId, destinationZoneId: dropoffZoneId }],
  }, { serviceZones: zones, tick: 0 });
  demand.advance(0);
  const dispatcher = createDispatcher({
    registry, serviceZones: zones, demand,
    positions: (id) => (id === taxiId ? { laneId: 'B' } : null),
    namespace, assignmentsPerStep: 1,
  });
  const dispatchStep = dispatcher.step(0);
  const assignment = dispatchStep.assignments[0] ?? null;
  if (!assignment) {
    return { error: 'dispatcher did not assign a taxi', dispatchReason: dispatchStep.reason, dispatchCount: dispatchStep.assignmentsCount };
  }
  const lifecycle = createRideFsm({ dispatcher, namespace: assignment.namespace, tick: 0 });
  const begin = lifecycle.begin({ assignment, eventId: 'begin:' + assignment.requestId, tick: 0 });
  const autopilot = createTaxiAutopilot({
    sessionId, worldEpoch: 0, initialTick: 0,
    taxiId, incarnation: 1, serviceZones: zones, lifecycle,
    start: { laneId: 'B', longitudeM: 0, speedMps: 0 },
    contextCompleteness: { vehicles: true, intent: true, distances: true, obstacles: true, zones: true, signals: true, priority: true },
    stopLines: [{ id: 'probe-stop-r', kind: STOP_LINE_KINDS.STOP, laneId: 'R', points: [[57, 0, 30], [63, 0, 30]] }],
    ambientDestination: { zoneId: pickupZoneId },
  });
  const assignResult = autopilot.assignRide(assignment);
  const pickupZone = zones.zone(pickupZoneId);
  const dropoffZone = zones.zone(dropoffZoneId);
  const eventTypes = [];
  const eventTicks = {};
  let pickupArrivedTick = null;
  let pickupCompleteTick = null;
  let dropoffArrivedTick = null;
  let dropoffCompleteTick = null;
  let pickupArrivedSpeed = null;
  let dropoffArrivedSpeed = null;
  let pickupInZone = false;
  let dropoffInZone = false;
  let pickupCompleteDwell = null;
  let dropoffCompleteDwell = null;
  let maxStepM = 0;
  let previous = null;
  let stopRuleSeen = false;
  let stopHeldTick = null;
  let stopHoldTicks = 0;
  let stopHoldCenterZ = null;
  let anchorStops = [];
  let terminalTick = null;
  let finalRead = null;
  let maxDwellSeen = 0;
  let readModelFrozen = false;
  let eventFrozen = false;
  let completed = false;
  let lastTick = -1;

  for (let tick = 0; tick < 120 * 60; tick += 1) {
    const read = autopilot.step(tick);
    lastTick = tick;
    readModelFrozen = Object.isFrozen(read) && Object.isFrozen(read.pose) && Object.isFrozen(read.events);
    eventFrozen = Object.isFrozen(read.events);
    if (previous !== null) {
      const stepM = Math.hypot(read.pose.x - previous.x, read.pose.z - previous.z);
      if (stepM > maxStepM) maxStepM = stepM;
    }
    previous = { x: read.pose.x, z: read.pose.z };
    if (read.service && read.service.gate) {
      if (read.service.gate.dwellTicks > maxDwellSeen) maxDwellSeen = read.service.gate.dwellTicks;
    }
    if (read.rules && read.rules.facts && read.rules.facts.stopRule === 'STOP') stopRuleSeen = true;
    if (read.control.ruleStopped) stopHoldTicks += 1;
    for (const event of read.events) {
      eventTypes.push(event.type);
      if (!(event.type in eventTicks)) eventTicks[event.type] = tick;
      if (event.type === 'ANCHOR_STOPPED') anchorStops.push({ tick, distanceToAnchorM: event.distanceToAnchorM, stopToleranceM: event.stopToleranceM });
      if (event.type === 'PICKUP_ARRIVED') {
        pickupArrivedTick = tick;
        pickupArrivedSpeed = read.pose.speedMps;
        pickupInZone = pointInServiceZone(pickupZone, read.pose.x, read.pose.z);
      }
      if (event.type === 'PICKUP_COMPLETE') {
        pickupCompleteTick = tick;
        pickupCompleteDwell = read.service.gate.dwellTicks;
      }
      if (event.type === 'DROPOFF_ARRIVED') {
        dropoffArrivedTick = tick;
        dropoffArrivedSpeed = read.pose.speedMps;
        dropoffInZone = pointInServiceZone(dropoffZone, read.pose.x, read.pose.z);
      }
      if (event.type === 'DROPOFF_COMPLETE') {
        dropoffCompleteTick = tick;
        dropoffCompleteDwell = read.service.gate.dwellTicks;
      }
      if (event.type === 'STOP_HELD') {
        stopHeldTick = tick;
        stopHoldCenterZ = read.pose.z;
      }
      if (event.type === 'RIDE_TERMINAL') terminalTick = tick;
    }
    finalRead = read;
    if (read.service && read.service.state === 'COMPLETED') completed = true;
    if (completed && terminalTick !== null && tick >= terminalTick + 120) break;
  }

  const ride = lifecycle.getRide(begin.rideId);
  const claimAfter = dispatcher.claim(taxiId);
  const journalLength = autopilot.events().length;
  const stats = autopilot.stats();

  // Demo/race autopilot stays a separate pure helper.
  const demoRace = { index: 0, progress: 0.5, routes: [{ length: 100, arcs: [{ start: 0, end: 100 }], pieces: [{ start: 0, end: 100, x: 0, z: 0, fx: 1, fz: 0, yaw: 0, dir: 0 }] }] };
  const demoInput = pursue(0, demoRace, { x: 50, z: 0, yaw: Math.PI / 2, speed: 5 }, 0);

  return {
    dispatchCount: dispatchStep.assignmentsCount,
    assignmentId: assignment.assignmentId,
    assignOk: assignResult.ok,
    assignStage: assignResult.stage,
    assignRouteSource: assignResult.routeSource,
    pickupZoneId,
    dropoffZoneId,
    eventTypes,
    eventTicks,
    pickupArrivedTick,
    pickupCompleteTick,
    dropoffArrivedTick,
    dropoffCompleteTick,
    pickupArrivedSpeed,
    dropoffArrivedSpeed,
    pickupInZone,
    dropoffInZone,
    pickupCompleteDwell,
    dropoffCompleteDwell,
    maxDwellSeen,
    anchorStops,
    maxStepM,
    stopRuleSeen,
    stopHeldTick,
    stopHoldTicks,
    stopHoldCenterZ,
    lastTick,
    completed,
    terminalTick,
    rideState: ride ? ride.state : null,
    rideTerminal: ride ? ride.terminal : null,
    rideReleaseReason: ride ? ride.releaseReason : null,
    claimReleased: claimAfter === null,
    finalStatus: finalRead ? finalRead.status : null,
    finalRouteKind: finalRead && finalRead.route ? finalRead.route.kind : null,
    finalRoutePath: finalRead && finalRead.route ? [...finalRead.route.path] : null,
    finalSpeedMps: finalRead ? finalRead.pose.speedMps : null,
    finalLongitudeM: finalRead ? finalRead.pose.longitudeM : null,
    readModelFrozen,
    eventFrozen,
    journalLength,
    stats: {
      pickupCompletions: stats.counters.pickupCompletions,
      dropoffCompletions: stats.counters.dropoffCompletions,
      terminalRides: stats.counters.terminalRides,
      anchorStops: stats.counters.anchorStops,
      ambientResumes: stats.counters.ambientResumes,
      reroutesApplied: stats.counters.reroutesApplied,
      decisions: stats.counters.decisions,
    },
    demoAutopilot: {
      keys: Object.keys(demoInput).sort(),
      gas: demoInput.gas,
      brake: demoInput.brake,
      turn: demoInput.turn,
    },
  };
})()`;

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

  const profile = await mkdtemp(join(tmpdir(), 'eden-taxi-autopilot-probe-'));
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
      if (!window.sim) return null;
      const data = window.sim.data();
      if (!(data.frames > 2) || !document.getElementById('loading').hidden || data.tick < 12) return null;
      return { frames: data.frames, tick: data.tick };
    })()`).catch(() => null);
    if (ready) break;
    await sleep(200);
  }
  if (!ready) {
    for (const error of errors.slice(0, 5)) console.error('console:', error);
    throw new Error('Game did not reach a ready first frame');
  }

  const failures = [];
  check(ready.frames > 2, 'app must reach first frame before probe scenario', failures);
  check(errors.length === 0, `console errors before scenario: ${errors.join(' | ')}`, failures);

  const result = await evaluate(PAGE_SCENARIO);
  if (!result || result.error) {
    console.error('Probe scenario failed:', result);
    await cleanup(1);
    return;
  }

  // Wait for the app loop to continue after the synchronous in-page ride.
  await sleep(350);
  const after = await evaluate(`(() => {
    const data = window.sim.data();
    return { frames: data.frames, tick: data.tick };
  })()`).catch(() => null);

  check(result.dispatchCount === 1, 'dispatcher must assign exactly one taxi', failures);
  check(result.assignOk === true && result.assignRouteSource === 'ASSIGNMENT',
    'taxi must adopt the real assigned pickup route', failures);
  check(result.pickupInZone === true && result.dropoffInZone === true,
    'arrivals must occur inside the real service zone polygons', failures);
  check(result.pickupArrivedSpeed <= 0.3 + 1e-9 && result.dropoffArrivedSpeed <= 0.3 + 1e-9,
    `arrival speeds must respect the 0.3 m/s gate threshold (${result.pickupArrivedSpeed}, ${result.dropoffArrivedSpeed})`, failures);
  check(result.pickupCompleteTick - result.pickupArrivedTick === 360,
    `pickup stage must complete after exactly 360 dwell intervals (${result.pickupCompleteTick - result.pickupArrivedTick})`, failures);
  check(result.dropoffCompleteTick - result.dropoffArrivedTick === 360,
    `dropoff stage must complete after exactly 360 dwell intervals (${result.dropoffCompleteTick - result.dropoffArrivedTick})`, failures);
  check(result.pickupCompleteDwell === 360 && result.dropoffCompleteDwell === 360,
    'gate dwell counters must be exactly 360 at completion (359 insufficient)', failures);
  check(result.maxDwellSeen === 360, `max gate dwell must be 360 (got ${result.maxDwellSeen})`, failures);
  check(result.anchorStops.length === 2, 'both real anchors must be stopped at once each', failures);
  check(result.anchorStops.every((stop) => stop.distanceToAnchorM <= 0.01 + 1e-9 && stop.stopToleranceM === 0.01),
    `anchor stops must respect 0.01 m tolerance (${JSON.stringify(result.anchorStops)})`, failures);
  check(result.maxStepM <= 0.09, `physical motion must never teleport (max step ${result.maxStepM})`, failures);
  check(result.stopRuleSeen === true && result.stopHoldTicks >= 100,
    `STOP rule must stop and dwell at the stop point (seen=${result.stopRuleSeen}, hold=${result.stopHoldTicks})`, failures);
  check(result.stopHeldTick !== null && result.stopHoldCenterZ <= 30 - 2.2 - 0.4 + 1e-6,
    `taxi must hold before the STOP line (center z ${result.stopHoldCenterZ})`, failures);
  check(result.completed === true && result.rideState === 'COMPLETED' && result.rideTerminal === true,
    `ride must end COMPLETED (${result.rideState})`, failures);
  check(result.rideReleaseReason === 'COMPLETED' && result.claimReleased === true,
    'dropoff completion must release the exact dispatcher claim', failures);
  check(result.finalStatus === 'COMPLETED' && result.finalRouteKind === 'AMBIENT',
    'terminal must clear service route and resume ambient route', failures);
  check(result.eventTicks.AMBIENT_RESUMED !== undefined, 'AMBIENT_RESUMED event must be emitted', failures);
  check(result.readModelFrozen === true && result.eventFrozen === true,
    'taxi read model and events must be deeply frozen', failures);
  check(result.journalLength <= 64, 'event journal must stay bounded at 64', failures);
  check(result.stats.pickupCompletions === 1 && result.stats.dropoffCompletions === 1
    && result.stats.terminalRides === 1 && result.stats.ambientResumes === 1,
  'completion counters must reflect one complete ride', failures);
  check(JSON.stringify(result.demoAutopilot.keys) === JSON.stringify(['brake', 'gas', 'turn'])
    && Number.isFinite(result.demoAutopilot.gas) && result.demoAutopilot.gas >= 0 && result.demoAutopilot.gas <= 1
    && Number.isFinite(result.demoAutopilot.brake) && result.demoAutopilot.brake >= 0 && result.demoAutopilot.brake <= 1
    && Number.isFinite(result.demoAutopilot.turn) && result.demoAutopilot.turn >= -1 && result.demoAutopilot.turn <= 1,
  'existing race/demo pursue() autopilot must remain separate and unchanged', failures);
  check(after && after.frames > ready.frames, 'app frame loop must continue after the taxi scenario', failures);
  check(errors.length === 0, `console errors during probe: ${errors.join(' | ')}`, failures);

  if (warnings.length > 0) {
    console.log(`Warnings (${warnings.length}):`);
    for (const warning of warnings.slice(0, 5)) console.log('  -', warning);
  }

  if (failures.length > 0) {
    console.error('TAXI AUTOPILOT PROBE FAILED');
    for (const failure of failures) console.error(`  ✗ ${failure}`);
    console.error('Result:', JSON.stringify(result, null, 2));
    await cleanup(1);
    return;
  }

  console.log('TAXI AUTOPILOT PROBE PASSED');
  console.log(JSON.stringify({
    frames: ready.frames,
    framesAfter: after ? after.frames : null,
    tick: result.lastTick,
    eventTicks: result.eventTicks,
    pickup: {
      arrivedTick: result.pickupArrivedTick,
      completeTick: result.pickupCompleteTick,
      dwell: result.pickupCompleteDwell,
      arrivalSpeedMps: result.pickupArrivedSpeed,
      inZone: result.pickupInZone,
    },
    dropoff: {
      arrivedTick: result.dropoffArrivedTick,
      completeTick: result.dropoffCompleteTick,
      dwell: result.dropoffCompleteDwell,
      arrivalSpeedMps: result.dropoffArrivedSpeed,
      inZone: result.dropoffInZone,
    },
    stopRule: {
      seen: result.stopRuleSeen,
      heldTick: result.stopHeldTick,
      holdTicks: result.stopHoldTicks,
      centerZ: result.stopHoldCenterZ,
    },
    anchorStops: result.anchorStops,
    maxStepM: result.maxStepM,
    rideState: result.rideState,
    releaseReason: result.rideReleaseReason,
    claimReleased: result.claimReleased,
    finalRoute: result.finalRoutePath,
    finalRouteKind: result.finalRouteKind,
    journalLength: result.journalLength,
    stats: result.stats,
  }, null, 2));
  await cleanup(0);
}

main().catch(async (error) => {
  console.error(error);
  process.exitCode = 1;
});
