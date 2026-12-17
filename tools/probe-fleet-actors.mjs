#!/usr/bin/env node
/**
 * Headless browser probe for authoritative live fleet actors (PBI 310).
 *
 * Starts the static server, opens `/?test` in headless Chrome via the DevTools
 * protocol and verifies the real browser composition:
 *   - the live population is 24 taxis + 40 civilians (64 actors) with unique
 *     IDs/classes, authoritative single-source state independent of camera and
 *     off-camera simulation continuing on fixed 120 Hz ticks;
 *   - selection only changes the camera target mirror and writes no actor or
 *     registry state;
 *   - a real profile activation reaches all 64 actors (including future
 *     vehicles) at the same common tick, preserves already-decided
 *     opportunities until the next decision tick and never teleports;
 *   - explicit takeover freezes pose/route/service, reconcile adopts the
 *     driven pose, return to AUTO keeps/replans without teleport, and only one
 *     PLAYER seat exists across seat switches;
 *   - dispose() returns ownership to zero and the app keeps running without
 *     console/shader errors.
 *
 *   node tools/probe-fleet-actors.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-fleet-actors.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_PORT || 5204);
const DEBUG_PORT = Number(process.env.PROBE_DEBUG_PORT || 9337);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-fleet-actors-probe-'));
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

  const deadline = Date.now() + 120000;
  let ready = null;
  while (Date.now() < deadline) {
    if (errors.length) break;
    ready = await evaluate(`(() => {
      if (!window.sim || !window.sim.fleetActors) return null;
      const data = window.sim.data();
      if (!(data.frames > 2) || !document.getElementById('loading').hidden || data.tick < 12) return null;
      return { frames: data.frames, tick: data.tick, fleet: data.fleet };
    })()`).catch(() => null);
    if (ready) break;
    await sleep(200);
  }
  if (!ready) {
    for (const error of errors.slice(0, 5)) console.error('console:', error);
    throw new Error('Game did not reach a ready first frame with live fleet actors');
  }

  const failures = [];

  // 1. Live population, off-camera single-source state and live frame progression.
  const initial = await evaluate(`(() => {
    const fleet = window.sim.fleetActors;
    const data = window.sim.data();
    const list = fleet.list();
    const frame = fleet.frame();
    const report = fleet.report();
    const ids = list.map((actor) => actor.vehicleId);
    const far = [...list].sort((a, b) => {
      const da = (a.x - window.sim.state.x) ** 2 + (a.z - window.sim.state.z) ** 2;
      const db = (b.x - window.sim.state.x) ** 2 + (b.z - window.sim.state.z) ** 2;
      return db - da;
    })[0];
    return {
      counts: fleet.counts(),
      frameVehicles: frame.vehicles.length,
      frameKeys: Object.keys(frame).sort(),
      uniqueIds: new Set(ids).size,
      sorted: ids.every((id, i) => i === 0 || ids[i - 1] < id),
      kinds: [...new Set(list.map((actor) => actor.driverKind))].sort(),
      classes: [...new Set(list.map((actor) => actor.classId))].sort(),
      modes: [...new Set(list.map((actor) => actor.controlMode))],
      healths: [...new Set(list.map((actor) => actor.health))],
      ownership: report.ownership,
      registryMatrix: fleet.registry.report().matrix.length,
      playerVehicleId: fleet.playerVehicleId,
      dataFleet: data.fleet,
      dataFleetPlayer: data.fleetPlayerVehicleId,
      far: far ? { vehicleId: far.vehicleId, tick: far.tick, x: far.x, z: far.z, speedMps: far.speedMps } : null,
      frames: data.frames,
      tick: data.tick,
      allAuto: list.every((actor) => actor.controlMode === 'AUTO'),
    };
  })()`);
  check(initial.counts.taxis === 24 && initial.counts.civilians === 40 && initial.counts.vehicles === 64,
    'live population must be 24 taxis + 40 civilians (64 actors)', failures);
  check(initial.frameVehicles === 64 && initial.uniqueIds === 64 && initial.sorted === true,
    'frame/list must expose 64 unique stable actor IDs', failures);
  check(JSON.stringify(initial.frameKeys) === JSON.stringify(['playerVehicleId', 'tick', 'vehicles']),
    'live frame must publish the compact documented fields', failures);
  check(initial.kinds.join(',') === 'CIVILIAN,TAXI'
    && initial.classes.every((classId) => classId === 'sedan' || classId === 'compact')
    && initial.classes.length >= 1,
  'actors must carry explicit TAXI/CIVILIAN kinds and sedan/compact classes', failures);
  check(initial.modes.length === 1 && initial.modes[0] === 'AUTO' && initial.allAuto === true,
    'initial live actors must all be AUTO', failures);
  check(initial.healths.length === 1 && initial.healths[0] === 'AVAILABLE',
    'initial live actors must all be healthy AVAILABLE', failures);
  check(initial.ownership.actors === 64 && initial.ownership.longitudinalControllers === 64
    && initial.ownership.playerSeats === 0 && initial.ownership.selection === 0,
  'initial ownership must count 64 actors/controllers and zero seats/selection', failures);
  check(initial.registryMatrix === 4, 'registry report matrix must keep four rows', failures);
  check(initial.playerVehicleId === null && initial.dataFleetPlayer === null,
    'with no fleet takeover playerVehicleId must be null', failures);
  check(initial.dataFleet && initial.dataFleet.vehicles === 64
    && initial.dataFleet.taxis === 24 && initial.dataFleet.civilians === 40,
  'sim.data().fleet must report the live 24+40 population', failures);

  const liveAfter = await waitUntilExpression(`(() => {
    const fleet = window.sim.fleetActors;
    const farId = ${JSON.stringify(initial.far?.vehicleId ?? null)};
    const far = farId ? fleet.get(farId) : null;
    const data = window.sim.data();
    if (!far || !(data.frames > ${initial.frames}) || !(data.tick > ${initial.tick})) return null;
    if (!(far.tick > ${initial.far?.tick ?? 0}) || !(far.x !== ${initial.far?.x ?? 0} || far.z !== ${initial.far?.z ?? 0})) return null;
    return {
      frames: data.frames,
      tick: data.tick,
      far: { tick: far.tick, x: far.x, z: far.z, speedMps: far.speedMps },
      selectedVehicleId: fleet.selectedVehicleId,
    };
  })()`, 8000) || { frames: 0, tick: 0, far: null, selectedVehicleId: null };
  check(liveAfter.frames > initial.frames && liveAfter.tick > initial.tick,
    'browser frame loop must keep advancing live fleet ticks', failures);
  check(liveAfter.far && initial.far && liveAfter.far.tick > initial.far.tick
    && Math.hypot(liveAfter.far.x - initial.far.x, liveAfter.far.z - initial.far.z) > 1e-6,
  'far off-camera actor must keep simulating on live ticks', failures);
  check(liveAfter.selectedVehicleId === null, 'no actor must be selected without a camera selection', failures);

  // Pause the host loop and drive exact 120 Hz ticks through the real composition
  // so common-tick/takeover assertions are deterministic in the browser.
  await evaluate(`(() => {
    window.sim.params.paused = true;
    window.sim.keys.clear();
    const stable = (value) => {
      if (value === null || typeof value !== 'object') return JSON.stringify(value);
      if (Array.isArray(value)) return '[' + value.map((item) => stable(item)).join(',') + ']';
      return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
    };
    window.__fleetProbe = {
      drive(n) {
        for (let i = 0; i < n; i += 1) window.sim.advance(1 / 120);
      },
      stable,
      same(left, right) {
        return stable(left) === stable(right);
      },
    };
  })()`);

  // 2. Selection is camera-only; it writes no actor or registry state.
  const selection = await evaluate(`(() => {
    const fleet = window.sim.fleetActors;
    window.__fleetProbe.drive(1);
    let list = fleet.list();
    const target = list.find((actor) => actor.driverKind === 'CIVILIAN' && !actor.selected);
    const before = fleet.get(target.vehicleId);
    const stateBefore = fleet.registry.state(target.vehicleId);
    const selected = fleet.selectVehicle(target.vehicleId);
    const after = fleet.get(target.vehicleId);
    const stateAfter = fleet.registry.state(target.vehicleId);
    const othersSelected = fleet.list().filter((actor) => actor.selected).length;
    const unknown = fleet.selectVehicle('missing-vehicle');
    const cleared = fleet.selectVehicle(null);
    return {
      selectedOk: selected.ok,
      selectedId: fleet.selectedVehicleId,
      selectedFlag: after.selected,
      othersSelected,
      before: { x: before.x, z: before.z, yaw: before.yaw, speedMps: before.speedMps,
        controlMode: before.controlMode, appliedProfileVersion: before.appliedProfileVersion,
        route: before.route.path.join('|'), laneId: before.laneId, laneStatus: before.laneStatus },
      after: { x: after.x, z: after.z, yaw: after.yaw, speedMps: after.speedMps,
        controlMode: after.controlMode, appliedProfileVersion: after.appliedProfileVersion,
        route: after.route.path.join('|'), laneId: after.laneId, laneStatus: after.laneStatus },
      stateSame: JSON.stringify(stateBefore) === JSON.stringify(stateAfter),
      unknownOk: unknown.ok,
      unknownReason: unknown.reason,
      clearedOk: cleared.ok,
      clearedId: fleet.selectedVehicleId,
    };
  })()`);
  check(selection.selectedOk === true && selection.selectedFlag === true && selection.othersSelected === 1,
    'selecting one actor must mark only that camera target', failures);
  check(JSON.stringify(selection.before) === JSON.stringify(selection.after) && selection.stateSame,
    'selection must not write actor or registry state', failures);
  check(selection.unknownOk === false && selection.unknownReason === 'UNKNOWN_VEHICLE',
    'selecting an unknown vehicle must be refused with UNKNOWN_VEHICLE', failures);
  check(selection.clearedOk === true && selection.clearedId === null,
    'clearing selection must clear the camera target mirror', failures);

  // 3. Real common-tick profile activation over all 64 actors + future actor.
  const activationPrep = await evaluate(`(() => {
    const fleet = window.sim.fleetActors;
    const store = window.sim.learning.store;
    const baseId = window.sim.learning.barrier.getState().activeVersionId;
    const base = store.getVersion(baseId);
    const oldValue = base.parameters.speed_delta_urban;
    const newVersionId = 'profile-academy-local-v2-fleet-probe';
    const delta = {
      baseVersionId: base.versionId,
      profileId: base.profileId,
      profileVersionId: newVersionId,
      validator: { contract: 'manual-tuning-test', version: 1 },
      segmentId: null,
      interventionId: 'probe-fleet-actors-intervention-1',
      reason: 'MANUAL_TUNING',
      origin: 'MANUAL_TUNING',
      changes: [{
        key: 'speed_delta_urban',
        unit: 'm/s',
        oldValue,
        newValue: oldValue === 2 ? 3 : 2,
      }],
    };
    const derived = store.derive(delta);
    const tickNow = fleet.tick;
    let activateAtTick = tickNow + 4;
    const mod = activateAtTick % 12;
    if (mod === 0 || mod >= 11) activateAtTick += 2;
    const nextDecisionTick = Math.ceil(activateAtTick / 12) * 12;
    const before = fleet.list();
    const published = fleet.publishProfileActivation({
      versionId: newVersionId,
      publishedAtTick: tickNow,
      activateAtTick,
    });
    return {
      baseVersionId: baseId,
      derivedOk: derived.ok,
      derivedCode: derived.code ?? null,
      newVersionId,
      tickNow,
      activateAtTick,
      nextDecisionTick,
      publishedOk: published.ok,
      publishedStatus: published.status ?? null,
      before: before.map((actor) => ({
        vehicleId: actor.vehicleId,
        version: actor.appliedProfileVersion,
        decisionTick: actor.decision ? actor.decision.decisionTick : null,
        decisionVersion: actor.decision ? actor.decision.profileVersionId : null,
      })),
    };
  })()`);
  check(activationPrep.derivedOk === true,
    `real immutable derived profile version must be created (${activationPrep.derivedCode})`, failures);
  check(activationPrep.publishedOk === true && activationPrep.publishedStatus === 'PUBLISHED',
    'profile activation must be published through the real activation controller', failures);
  check(activationPrep.before.length === 64
    && activationPrep.before.every((actor) => actor.version === activationPrep.baseVersionId),
  'all 64 actors must initially carry the configured base profile version', failures);

  const activationResult = await evaluate(`(() => {
    const fleet = window.sim.fleetActors;
    const info = ${JSON.stringify(activationPrep)};
    const stepsToActivation = info.activateAtTick - fleet.tick;
    window.__fleetProbe.drive(stepsToActivation - 1);
    const atBefore = fleet.list();
    window.__fleetProbe.drive(1);
    const atActivation = fleet.list();
    const continuityOk = atActivation.every((actor) => {
      const prev = atBefore.find((item) => item.vehicleId === actor.vehicleId);
      const distance = Math.hypot(actor.x - prev.x, actor.z - prev.z);
      const moveBound = Math.max(prev.speedMps, actor.speedMps) / 120 + 0.01;
      const speedDelta = Math.abs(actor.speedMps - prev.speedMps);
      const headingDelta = Math.abs(Math.atan2(Math.sin(actor.headingRad - prev.headingRad), Math.cos(actor.headingRad - prev.headingRad)));
      return distance <= moveBound && speedDelta <= 0.05 && headingDelta <= 0.05;
    });
    const atActivationSummary = {
      tick: fleet.tick,
      allNewVersion: atActivation.every((actor) => actor.appliedProfileVersion === info.newVersionId),
      appliedTicks: [...new Set(atActivation.map((actor) => actor.profileAppliedTick))],
      oldDecisionsPreserved: atActivation.every((actor) => actor.decision !== null
        && actor.decision.profileVersionId === info.baseVersionId
        && actor.decision.decisionTick < info.activateAtTick),
      continuityOk,
      registryStateOk: atActivation.every((actor) => {
        const state = fleet.registry.state(actor.vehicleId);
        return state.appliedProfileVersion === info.newVersionId && state.tick === info.activateAtTick;
      }),
    };
    const stepsToDecision = info.nextDecisionTick - fleet.tick;
    window.__fleetProbe.drive(stepsToDecision);
    const atDecision = fleet.list();
    const atDecisionSummary = {
      tick: fleet.tick,
      allNewVersion: atDecision.every((actor) => actor.appliedProfileVersion === info.newVersionId),
      allNewDecisions: atDecision.every((actor) => actor.decision !== null
        && actor.decision.decisionTick === info.nextDecisionTick
        && actor.decision.profileVersionId === info.newVersionId),
      sampleDecision: atDecision[0].decision,
    };
    const spawned = fleet.spawnActor({ driverKind: 'TAXI', tick: fleet.tick });
    const futureVersion = spawned.ok && spawned.snapshot ? spawned.snapshot.appliedProfileVersion : null;
    const futureLaneProjection = spawned.ok ? fleet.graph.projectOnLane(spawned.snapshot.laneId, {
      x: spawned.snapshot.x, y: 0, z: spawned.snapshot.z,
    }) !== null : false;
    const removed = spawned.ok ? fleet.removeActor(spawned.vehicleId, { tick: fleet.tick }) : { ok: false };
    return {
      atActivation: atActivationSummary,
      atDecision: atDecisionSummary,
      future: {
        spawnOk: spawned.ok === true,
        version: futureVersion,
        realLanePoint: futureLaneProjection,
        removedOk: removed.ok === true,
        countsRestored: fleet.counts().taxis === 24 && fleet.counts().civilians === 40,
      },
      baseVersionId: info.baseVersionId,
      newVersionId: info.newVersionId,
    };
  })()`);
  check(activationResult.atActivation.allNewVersion === true
    && activationResult.atActivation.appliedTicks.length === 1
    && activationResult.atActivation.appliedTicks[0] === activationPrep.activateAtTick,
  'profile activation must reach every actor at the same common tick', failures);
  check(activationResult.atActivation.oldDecisionsPreserved === true,
    'activation must preserve already-decided opportunities until the next decision tick', failures);
  check(activationResult.atActivation.continuityOk === true,
    'activation tick must not teleport/reset actor pose or speed', failures);
  check(activationResult.atActivation.registryStateOk === true,
    'registry state must carry the common version/tick for all actors', failures);
  check(activationResult.atDecision.allNewDecisions === true,
    'all actors must use the new profile version on their next decision tick', failures);
  check(activationResult.future.spawnOk === true
    && activationResult.future.version === activationPrep.newVersionId
    && activationResult.future.realLanePoint === true
    && activationResult.future.removedOk === true
    && activationResult.future.countsRestored === true,
  'future actors must bind the active profile and spawn at real lane points', failures);

  // 4. Takeover/selection/return continuity, single PLAYER seat and no teleport.
  const takeoverFlow = await evaluate(`(() => {
    const fleet = window.sim.fleetActors;
    const drive = window.__fleetProbe.drive;
    const same = window.__fleetProbe.same;
    drive(1);
    const list = fleet.list();
    const taxi = list.find((actor) => actor.driverKind === 'TAXI');
    const civil = list.find((actor) => actor.driverKind === 'CIVILIAN');
    const taxiService = {
      rideId: 'probe-ride-310',
      requestId: 'probe-request-310',
      assignmentId: 'probe-assignment-310',
      rideState: 'TO_PICKUP',
      passenger: { id: 'probe-passenger-310', state: 'WAITING' },
      pickupZoneId: 'probe-zone-pickup',
      dropoffZoneId: 'probe-zone-dropoff',
    };
    const civilService = {
      rideId: 'probe-ride-civil',
      assignmentId: 'probe-assignment-civil',
      rideState: 'ON_TRIP',
    };
    fleet.setServiceState(taxi.vehicleId, taxiService);
    fleet.setServiceState(civil.vehicleId, civilService);
    fleet.selectVehicle(taxi.vehicleId);
    const beforeTakeover = fleet.get(taxi.vehicleId);
    let nextTick = fleet.nextTick;
    const takeoverRequest = fleet.takeover(taxi.vehicleId, { mode: 'MANUAL', tick: nextTick });
    drive(1);
    const afterTakeover = fleet.get(taxi.vehicleId);
    const takeover = {
      requestOk: takeoverRequest.ok === true,
      action: takeoverRequest.action,
      tick: fleet.tick,
      mode: afterTakeover.controlMode,
      playerSeatId: fleet.playerSeat ? fleet.playerSeat.vehicleId : null,
      playerVehicleId: fleet.playerVehicleId,
      playerSeatFlag: afterTakeover.playerSeat,
      poseFrozen: afterTakeover.x === beforeTakeover.x && afterTakeover.z === beforeTakeover.z
        && afterTakeover.yaw === beforeTakeover.yaw && afterTakeover.speedMps === beforeTakeover.speedMps,
      routeSame: JSON.stringify(afterTakeover.route.path) === JSON.stringify(beforeTakeover.route.path)
        && JSON.stringify(afterTakeover.route.destination) === JSON.stringify(beforeTakeover.route.destination),
      serviceSame: same(afterTakeover.service, taxiService),
      decisionCleared: afterTakeover.decision === null,
      registryMode: fleet.registry.state(taxi.vehicleId).controlMode,
    };
    drive(2);
    const frozenAfterTicks = fleet.get(taxi.vehicleId);
    const frozen = {
      samePose: frozenAfterTicks.x === afterTakeover.x && frozenAfterTicks.z === afterTakeover.z,
      sameSpeed: frozenAfterTicks.speedMps === afterTakeover.speedMps,
      tickAdvanced: frozenAfterTicks.tick > afterTakeover.tick,
    };
    // Reconcile a driven pose along the current lane before the next world step.
    const lane = fleet.get(taxi.vehicleId);
    let deltaM = 1.1;
    let px = lane.x + Math.cos(lane.headingRad) * deltaM;
    let pz = lane.z + Math.sin(lane.headingRad) * deltaM;
    let projection = fleet.graph.locateLane({ x: px, y: 0, z: pz, heading: lane.headingRad }, {
      access: lane.route.access, maxDistanceM: 4, headingToleranceRad: Math.PI / 3,
    });
    if (projection === null) {
      deltaM = -1.1;
      px = lane.x + Math.cos(lane.headingRad) * deltaM;
      pz = lane.z + Math.sin(lane.headingRad) * deltaM;
      projection = fleet.graph.locateLane({ x: px, y: 0, z: pz, heading: lane.headingRad }, {
        access: lane.route.access, maxDistanceM: 4, headingToleranceRad: Math.PI / 3,
      });
    }
    nextTick = fleet.nextTick;
    const reconcileResult = fleet.reconcile(taxi.vehicleId, {
      tick: nextTick,
      positionM: [px, 0, pz],
      headingRad: lane.headingRad,
      speedMps: 4.5,
    });
    drive(1);
    const driven = fleet.get(taxi.vehicleId);
    const reconcile = {
      ok: reconcileResult.ok === true,
      projectionOk: projection !== null,
      onRoute: reconcileResult.onRoute === true,
      mode: driven.controlMode,
      poseAdopted: Math.abs(driven.x - px) < 1e-9 && Math.abs(driven.z - pz) < 1e-9,
      speedAdopted: Math.abs(driven.speedMps - 4.5) < 1e-9,
      laneSame: driven.laneId === lane.laneId,
      serviceSame: same(driven.service, taxiService),
    };
    const beforeReturn = fleet.get(taxi.vehicleId);
    nextTick = fleet.nextTick;
    const returnRequest = fleet.returnToAuto(taxi.vehicleId, { tick: nextTick });
    drive(1);
    const resumed = fleet.get(taxi.vehicleId);
    const returnStep = fleet.lastStepTransitions;
    const coastDistance = Math.hypot(resumed.x - beforeReturn.x, resumed.z - beforeReturn.z);
    const returned = {
      requestOk: returnRequest.ok === true,
      routeReplanned: returnRequest.routeReplanned === false,
      transitionAction: returnStep.length ? returnStep[0].action : null,
      mode: resumed.controlMode,
      playerSeatId: fleet.playerSeat ? fleet.playerSeat.vehicleId : null,
      playerVehicleId: fleet.playerVehicleId,
      routeSame: JSON.stringify(resumed.route.path) === JSON.stringify(beforeReturn.route.path)
        && JSON.stringify(resumed.route.destination) === JSON.stringify(beforeReturn.route.destination),
      serviceSame: same(resumed.service, taxiService),
      coastBounded: coastDistance <= 4.5 / 120 + 1e-6,
      coastDistance,
      speedKept: Math.abs(resumed.speedMps - 4.5) < 1e-9,
      decisionClearedOnCoast: resumed.decision === null,
      routeReplannedLast: resumed.routeReplannedLast,
    };
    drive(1);
    const afterCoast = fleet.get(taxi.vehicleId);
    const resumeDecision = {
      mode: afterCoast.controlMode,
      hasDecision: afterCoast.decision !== null,
      decisionTick: afterCoast.decision ? afterCoast.decision.decisionTick : null,
      decisionProfileVersion: afterCoast.decision ? afterCoast.decision.profileVersionId : null,
      decisionProfileMatchesApplied: afterCoast.decision
        ? afterCoast.decision.profileVersionId === afterCoast.appliedProfileVersion : false,
    };
    // Single PLAYER seat: taking over the civilian releases the taxi in same tick.
    nextTick = fleet.nextTick;
    fleet.takeover(taxi.vehicleId, { mode: 'MANUAL', tick: nextTick });
    drive(1);
    const taxiBeforeSwitch = fleet.get(taxi.vehicleId);
    const civilBefore = fleet.get(civil.vehicleId);
    nextTick = fleet.nextTick;
    const switchRequest = fleet.takeover(civil.vehicleId, { mode: 'LEARNING', tick: nextTick });
    drive(1);
    const switchTransitions = fleet.lastStepTransitions;
    const activeAfterSwitch = fleet.list().filter((actor) => actor.controlMode !== 'AUTO');
    const taxiAfterSwitch = fleet.get(taxi.vehicleId);
    const civilAfterSwitch = fleet.get(civil.vehicleId);
    const switchFlow = {
      requestOk: switchRequest.ok === true,
      action: switchRequest.action,
      seatSwitchFrom: switchRequest.seatSwitchFrom,
      transitions: switchTransitions.map((entry) => ({
        vehicleId: entry.vehicleId, action: entry.action, fromMode: entry.fromMode, toMode: entry.toMode,
      })),
      activeCount: activeAfterSwitch.length,
      activeId: activeAfterSwitch[0] ? activeAfterSwitch[0].vehicleId : null,
      seatId: fleet.playerSeat ? fleet.playerSeat.vehicleId : null,
      playerVehicleId: fleet.playerVehicleId,
      singleSeatFlag: fleet.list().filter((actor) => actor.playerSeat).length === 1,
      taxiMode: taxiAfterSwitch.controlMode,
      taxiServiceSame: same(taxiAfterSwitch.service, taxiService),
      taxiRouteSame: JSON.stringify(taxiAfterSwitch.route.destination) === JSON.stringify(taxiBeforeSwitch.route.destination),
      taxiMoveBounded: Math.hypot(taxiAfterSwitch.x - taxiBeforeSwitch.x, taxiAfterSwitch.z - taxiBeforeSwitch.z)
        <= 4.5 / 120 + 0.01,
      civilMode: civilAfterSwitch.controlMode,
      civilPoseFrozen: civilAfterSwitch.x === civilBefore.x && civilAfterSwitch.z === civilBefore.z
        && civilAfterSwitch.speedMps === civilBefore.speedMps,
      civilServiceSame: same(civilAfterSwitch.service, civilService),
    };
    nextTick = fleet.nextTick;
    const releaseCivil = fleet.returnToAuto(civil.vehicleId, { tick: nextTick });
    drive(1);
    const afterRelease = fleet.list();
    const release = {
      requestOk: releaseCivil.ok === true,
      action: fleet.lastStepTransitions.length ? fleet.lastStepTransitions[0].action : null,
      nonAutoCount: afterRelease.filter((actor) => actor.controlMode !== 'AUTO').length,
      playerSeat: fleet.playerSeat,
      playerVehicleId: fleet.playerVehicleId,
      civilServiceSame: same(fleet.get(civil.vehicleId).service, civilService),
    };
    return { takeover, frozen, reconcile, returned, resumeDecision, switchFlow, release };
  })()`);
  check(takeoverFlow.takeover.requestOk === true && takeoverFlow.takeover.action === 'TAKE_MANUAL'
    && takeoverFlow.takeover.mode === 'MANUAL'
    && takeoverFlow.takeover.playerSeatId === takeoverFlow.takeover.playerVehicleId
    && takeoverFlow.takeover.playerSeatFlag === true
    && takeoverFlow.takeover.registryMode === 'MANUAL',
  'takeover must schedule and apply a real MANUAL PLAYER seat', failures);
  check(takeoverFlow.takeover.poseFrozen === true && takeoverFlow.takeover.routeSame === true
    && takeoverFlow.takeover.serviceSame === true && takeoverFlow.takeover.decisionCleared === true,
  'takeover must freeze exact pose/route/service and clear the decision without teleport', failures);
  check(takeoverFlow.frozen.samePose === true && takeoverFlow.frozen.sameSpeed === true
    && takeoverFlow.frozen.tickAdvanced === true,
  'suspended MANUAL actor must stay frozen while ticks advance', failures);
  check(takeoverFlow.reconcile.ok === true && takeoverFlow.reconcile.projectionOk === true
    && takeoverFlow.reconcile.mode === 'MANUAL' && takeoverFlow.reconcile.poseAdopted === true
    && takeoverFlow.reconcile.speedAdopted === true && takeoverFlow.reconcile.laneSame === true
    && takeoverFlow.reconcile.serviceSame === true,
  'reconcile must adopt the driven pose exactly without snapping back', failures);
  check(takeoverFlow.returned.requestOk === true && takeoverFlow.returned.routeReplanned === true
    && takeoverFlow.returned.transitionAction === 'RETURN_TO_AUTO'
    && takeoverFlow.returned.mode === 'AUTO'
    && takeoverFlow.returned.playerSeatId === null && takeoverFlow.returned.playerVehicleId === null
    && takeoverFlow.returned.routeSame === true && takeoverFlow.returned.serviceSame === true
    && takeoverFlow.returned.coastBounded === true && takeoverFlow.returned.speedKept === true
    && takeoverFlow.returned.decisionClearedOnCoast === true
    && takeoverFlow.returned.routeReplannedLast === false,
  'return to AUTO must keep route/service and reconcile without teleport', failures);
  check(takeoverFlow.resumeDecision.mode === 'AUTO' && takeoverFlow.resumeDecision.hasDecision === true
    && takeoverFlow.resumeDecision.decisionProfileMatchesApplied === true,
  'AUTO must resume policy decisions from the next tick with the applied profile', failures);
  check(takeoverFlow.switchFlow.requestOk === true && takeoverFlow.switchFlow.action === 'REQUEST_LEARNING'
    && takeoverFlow.switchFlow.seatSwitchFrom !== null
    && takeoverFlow.switchFlow.transitions.length === 2
    && takeoverFlow.switchFlow.transitions.some((entry) => entry.action === 'VEHICLE_SWITCH' && entry.toMode === 'AUTO')
    && takeoverFlow.switchFlow.transitions.some((entry) => entry.action === 'REQUEST_LEARNING' && entry.toMode === 'LEARNING')
    && takeoverFlow.switchFlow.activeCount === 1
    && takeoverFlow.switchFlow.activeId === takeoverFlow.switchFlow.seatId
    && takeoverFlow.switchFlow.seatId === takeoverFlow.switchFlow.playerVehicleId
    && takeoverFlow.switchFlow.singleSeatFlag === true
    && takeoverFlow.switchFlow.taxiMode === 'AUTO'
    && takeoverFlow.switchFlow.taxiServiceSame === true && takeoverFlow.switchFlow.taxiRouteSame === true
    && takeoverFlow.switchFlow.taxiMoveBounded === true
    && takeoverFlow.switchFlow.civilMode === 'LEARNING' && takeoverFlow.switchFlow.civilPoseFrozen === true
    && takeoverFlow.switchFlow.civilServiceSame === true,
  'taking over another actor must release the previous seat in one tick with a single PLAYER seat', failures);
  check(takeoverFlow.release.requestOk === true && takeoverFlow.release.action === 'RETURN_TO_AUTO'
    && takeoverFlow.release.nonAutoCount === 0 && takeoverFlow.release.playerSeat === null
    && takeoverFlow.release.playerVehicleId === null && takeoverFlow.release.civilServiceSame === true,
  'final return to AUTO must release the single PLAYER seat and keep service continuity', failures);

  // 5. Disposal brings ownership to zero; the app keeps running without errors.
  const disposed = await evaluate(`(() => {
    const fleet = window.sim.fleetActors;
    const first = fleet.dispose();
    const report = fleet.report();
    const second = fleet.dispose();
    const beforeFrames = window.sim.data().frames;
    return {
      firstOk: first.ok === true && first.disposed === true && first.alreadyDisposed === false,
      releasedActors: first.releasedActors,
      releasedControllers: first.releasedControllers,
      ownership: report.ownership,
      listLength: fleet.list().length,
      frameVehicles: fleet.frame().vehicles.length,
      playerSeat: fleet.playerSeat,
      playerVehicleId: fleet.playerVehicleId,
      selectedVehicleId: fleet.selectedVehicleId,
      counts: fleet.counts(),
      registryVehicles: fleet.registry.counts().vehicles,
      secondAlready: second.alreadyDisposed === true,
      secondOwnership: second.ownership,
      stepRefused: fleet.step(fleet.nextTick).ok === false && fleet.step(fleet.nextTick).reason === 'DISPOSED',
      selectRefused: fleet.selectVehicle('x').reason === 'DISPOSED',
      beforeFrames,
    };
  })()`);
  check(disposed.firstOk === true && disposed.releasedActors === 64
    && disposed.releasedControllers === 64
    && disposed.ownership.actors === 0 && disposed.ownership.longitudinalControllers === 0
    && disposed.ownership.playerSeats === 0 && disposed.ownership.selection === 0,
  'dispose() must release all actors/controllers/seats/selection to zero ownership', failures);
  check(disposed.listLength === 0 && disposed.frameVehicles === 0
    && disposed.playerSeat === null && disposed.playerVehicleId === null
    && disposed.selectedVehicleId === null && disposed.counts.vehicles === 0
    && disposed.registryVehicles === 0,
  'disposed fleet must expose zero actors, frame rows, seats, selection and registry counts', failures);
  check(disposed.secondAlready === true && disposed.secondOwnership.actors === 0
    && disposed.stepRefused === true && disposed.selectRefused === true,
  'second dispose must be idempotent and disposed commands refused with DISPOSED', failures);

  // Resume the host loop and verify frames still advance with no console errors.
  await evaluate(`(() => { window.sim.params.paused = false; })()`);
  await sleep(400);
  const finalState = await evaluate(`(() => ({
    frames: window.sim.data().frames,
    tick: window.sim.data().tick,
    paused: window.sim.params.paused,
  }))()`);
  check(finalState.frames > disposed.beforeFrames && finalState.paused === false,
    'app must keep advancing frames after fleet actors are disposed', failures);

  const result = {
    ready,
    initial: {
      counts: initial.counts,
      frameVehicles: initial.frameVehicles,
      ownership: initial.ownership,
      far: initial.far,
    },
    liveAfter,
    selection,
    activation: {
      baseVersionId: activationPrep.baseVersionId,
      newVersionId: activationPrep.newVersionId,
      activateAtTick: activationPrep.activateAtTick,
      nextDecisionTick: activationPrep.nextDecisionTick,
      published: activationPrep.publishedStatus,
      atActivation: activationResult.atActivation,
      atDecisionTick: activationResult.atDecision.tick,
      atDecisionAllNew: activationResult.atDecision.allNewDecisions,
      future: activationResult.future,
    },
    takeoverFlow,
    disposed,
    finalState,
    failures,
  };
  console.log('fleet actors probe:', JSON.stringify(result, null, 2));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 3).join(' | '));
  if (errors.length) console.error('console errors:', errors.slice(0, 5).join(' | '));

  if (!failures.length && !errors.length) {
    console.log('✓ live fleet actors browser probe passed');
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
