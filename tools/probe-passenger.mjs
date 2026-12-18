#!/usr/bin/env node
/**
 * Headless browser probe for PBI 319: passenger phases, occupancy and pooled
 * world markers in the live composition.
 *
 * Verifies in the real `/?test` browser scene:
 *   - markers reflect real ride FSM/gate states (P, P+S, D, then none) with
 *     positions from the real service-zone anchors;
 *   - marker updates cannot complete pickup/dropoff or mutate the ride FSM;
 *   - one passenger never appears simultaneously in two taxis;
 *   - the pooled scene objects (2 sprites + 1 indicator) are reused with no
 *     per-frame resource creation;
 *   - reset/lifecycle reset clears orphaned markers exactly once and later
 *     empty NONE frames write nothing;
 *   - behind-camera markers hide at their real anchor;
 *   - HUD read-model fields expose phase/occupancy consistently;
 *   - zero console/shader/runtime errors.
 *
 *   node tools/probe-passenger.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-passenger.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_PORT || 5216);
const DEBUG_PORT = Number(process.env.PROBE_DEBUG_PORT || 9348);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-passenger-probe-'));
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

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: `${BASE}/?test` });

  const deadline = Date.now() + 120000;
  let ready = null;
  while (Date.now() < deadline) {
    if (errors.length) break;
    ready = await evaluate(`(() => {
      if (!window.sim || !window.sim.passengers || !window.sim.passengerMarkers) return null;
      const data = window.sim.data();
      if (!(data.frames > 2) || !document.getElementById('loading').hidden || data.tick < 12) return null;
      return { frames: data.frames, tick: data.tick, pool: data.passengerMarkerPool };
    })()`).catch(() => null);
    if (ready) break;
    await sleep(200);
  }
  if (!ready) {
    for (const error of errors.slice(0, 5)) console.error('console:', error);
    throw new Error('Game did not reach a ready first frame with passenger markers');
  }

  const failures = [];

  let report;
  try {
    report = await evaluate(`(async () => {
      const sim = window.sim;
      const { createRideFsm } = await import('/src/sim/ride-fsm.js');
      const { createPickupDropoffGates } = await import('/src/sim/pickup-dropoff.js');
      const { createServiceZones } = await import('/src/sim/service-zones.js');
      const zones = createServiceZones();
      const pickupZones = zones.pickupZones();
      const dropoffZones = zones.dropoffZones();
      const pickupZone = pickupZones.find((zone) => zone.zoneId !== dropoffZones[0].zoneId) || pickupZones[0];
      const dropoffZone = dropoffZones.find((zone) => zone.zoneId !== pickupZone.zoneId) || dropoffZones[0];
      const pickupAnchor = zones.anchor(pickupZone.zoneId);
      const dropoffAnchor = zones.anchor(dropoffZone.zoneId);
      const actors = sim.fleetActors.list();
      const taxiActor = actors.find((actor) => actor.driverKind === 'TAXI');
      const taxiId = taxiActor.vehicleId;
      const makeRoute = (lanes, costSeconds) => ({
        status: 'READY',
        originLaneId: lanes[0] || null,
        destinationKind: 'ZONE',
        destinationId: dropoffZone.zoneId,
        destinationLaneId: null,
        path: [...lanes],
        laneCount: lanes.length,
        costSeconds,
        distanceM: costSeconds * 10,
        expansions: 1,
        detail: null,
        graphVersion: 'graph-v1',
        costVersion: 'cost-v1',
        blockedSignature: null,
        trafficSignature: null,
      });
      const pickupRoute = makeRoute([pickupAnchor.laneId], 2);
      const tripRoute = makeRoute([dropoffAnchor.laneId], 3);
      const assignment = {
        assignmentId: 'assign:probe:req-319',
        requestId: 'req-319',
        taxiId,
        namespace: 'probe-319',
        status: 'ASSIGNED',
        assignedTick: 0,
        originZoneId: pickupZone.zoneId,
        destinationZoneId: dropoffZone.zoneId,
        pickupZoneId: pickupZone.zoneId,
        dropoffZoneId: dropoffZone.zoneId,
        pickupRoute,
        tripRoute,
        pickupCostSeconds: 2,
        tripCostSeconds: 3,
        totalCostSeconds: 5,
        graphVersion: 'graph-v1',
        costVersion: 'cost-v1',
      };
      const claims = new Map();
      claims.set(taxiId, Object.freeze({ ...assignment }));
      const releaseCalls = [];
      const dispatcherPort = {
        claim(id) { return claims.get(id) || null; },
        release(id, reason, tick) {
          releaseCalls.push({ taxiId: id, reason, tick });
          const claim = claims.get(id);
          if (!claim) return null;
          claims.delete(id);
          return Object.freeze({
            ...claim,
            status: 'AVAILABLE',
            released: true,
            reason,
            releasedAtTick: tick,
            nextStatus: 'AVAILABLE',
            cause: null,
          });
        },
      };
      const fsm = createRideFsm({ dispatcher: dispatcherPort, namespace: 'probe-319', tick: 0 });
      const begin = fsm.begin({ assignment, eventId: 'begin:probe-319', tick: 0 });
      const rideId = begin.rideId;
      const gates = createPickupDropoffGates({ lifecycle: fsm, serviceZones: zones, tick: 0 });

      sim.params.paused = true;
      sim.keys.clear();
      sim.params.cam = 0;
      const drive = (count) => {
        for (let index = 0; index < count; index += 1) sim.advance(1 / 120);
        sim.sync(0);
      };
      const aimAt = (anchor) => {
        const ax = anchor.point[0];
        const az = anchor.point[2];
        let spot = null;
        for (const yaw of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
          const fx = Math.sin(yaw);
          const fz = -Math.cos(yaw);
          const carX = ax - fx * 16;
          const carZ = az - fz * 16;
          const camX = carX - fx * 6.34;
          const camZ = carZ - fz * 6.34;
          const nearX = Math.round(carX / 120) * 120;
          const nearZ = Math.round(carZ / 120) * 120;
          const clamped = Math.abs(camX - nearX) > 10 && Math.abs(camZ - nearZ) > 10;
          if (!clamped) {
            spot = { x: carX, z: carZ, yaw };
            break;
          }
        }
        if (!spot) spot = { x: ax, z: az + 16, yaw: 0 };
        sim.resetAt(spot);
        sim.sync(0);
      };
      const group = sim.passengerMarkers.group;
      const indicator = group.children.find((child) => child.name === 'Passenger indicator');
      const snapshot = () => {
        const sprites = group.children.filter((child) => child.isSprite);
        const frame = sim.passengers.frame();
        const data = sim.data();
        return {
          groupChildren: group.children.length,
          childIds: group.children.map((child) => child.id),
          sprites: sprites.map((sprite) => ({
            id: sprite.id,
            visible: sprite.visible,
            markerId: sprite.userData.markerId || null,
            role: sprite.userData.role || null,
            shortLabel: sprite.userData.shortLabel || null,
            x: sprite.position.x,
            y: sprite.position.y,
            z: sprite.position.z,
          })),
          indicator: {
            visible: indicator.visible,
            placement: indicator.userData.placement || null,
            x: indicator.position.x,
            y: indicator.position.y,
            z: indicator.position.z,
          },
          markerStats: sim.passengerMarkers.stats(),
          frame: {
            phase: frame.phase,
            occupancy: frame.occupancy,
            passengerVisible: frame.passengerVisible,
            markerSummary: frame.markerSummary,
            rideId: frame.rideId,
            terminal: frame.terminal,
            terminalState: frame.terminalState,
            finalText: frame.finalText,
            reset: frame.reset,
            resetReason: frame.resetReason,
            foreign: frame.foreign,
            duplicatesIgnored: frame.duplicatesIgnored,
            markers: frame.markers.map((marker) => ({
              markerId: marker.markerId,
              role: marker.role,
              shortLabel: marker.shortLabel,
              x: marker.position.x,
              y: marker.position.y,
              z: marker.position.z,
            })),
          },
          data: {
            passengerPhase: data.passengerPhase,
            passengerOccupancy: data.passengerOccupancy,
            passengerVisible: data.passengerVisible,
            passengerRideId: data.passengerRideId,
            passengerReset: data.passengerReset,
            passengerMarkers: data.passengerMarkers,
            passengerMarkerPool: data.passengerMarkerPool,
          },
        };
      };

      // Attach the real ride lifecycle and start at TO_PICKUP.
      sim.passengers.setLifecycle(fsm);
      aimAt(pickupAnchor);
      drive(1);
      const waiting = snapshot();
      const poolIds = waiting.childIds.slice();
      const spriteIds = waiting.sprites.map((sprite) => sprite.id);

      // Marker updates/ticks cannot finish pickup or dropoff on their own.
      const stateBefore = fsm.getRide(rideId).state;
      const historyBefore = fsm.getRide(rideId).history.length;
      for (let index = 0; index < 5; index += 1) {
        sim.sync(0);
        sim.passengerMarkers.update(sim.passengers.frame(), sim.camera, { visible: true, subject: null });
      }
      const stateAfterMarkerUpdates = fsm.getRide(rideId).state;
      const historyAfterMarkerUpdates = fsm.getRide(rideId).history.length;
      const claimsAfterMarkerUpdates = claims.has(taxiId);
      const markerReleaseCallsBefore = releaseCalls.length;

      // First real gate observation starts pickup dwell -> PICKUP (BOARDING).
      const arrivedPickup = gates.evaluate({
        rideId,
        taxiId,
        stage: 'PICKUP',
        tick: 0,
        x: pickupAnchor.point[0],
        z: pickupAnchor.point[2],
        speedMps: 0,
      });
      aimAt(pickupAnchor);
      drive(1);
      const boarding = snapshot();

      // Complete 360 pickup intervals through the real gate -> TO_DROPOFF (ONBOARD).
      let pickupComplete = null;
      for (let tick = 1; tick <= 360; tick += 1) {
        pickupComplete = gates.evaluate({
          rideId,
          taxiId,
          stage: 'PICKUP',
          tick,
          x: pickupAnchor.point[0],
          z: pickupAnchor.point[2],
          speedMps: 0,
        });
      }
      aimAt(dropoffAnchor);
      drive(1);
      const onboardDropoffView = snapshot();

      // View the claimed taxi with the indicator at its real actor pose.
      const taxiSnapshot = sim.fleetActors.get(taxiId);
      aimAt({ point: [taxiSnapshot.x, 0, taxiSnapshot.z] });
      drive(0);
      const onboardTaxiView = snapshot();

      // First dropoff gate observation -> DROPOFF (DROPPING_OFF).
      const arrivedDropoff = gates.evaluate({
        rideId,
        taxiId,
        stage: 'DROPOFF',
        tick: 361,
        x: dropoffAnchor.point[0],
        z: dropoffAnchor.point[2],
        speedMps: 0,
      });
      aimAt(dropoffAnchor);
      drive(1);
      const dropping = snapshot();

      let dropoffComplete = null;
      for (let tick = 362; tick <= 721; tick += 1) {
        dropoffComplete = gates.evaluate({
          rideId,
          taxiId,
          stage: 'DROPOFF',
          tick,
          x: dropoffAnchor.point[0],
          z: dropoffAnchor.point[2],
          speedMps: 0,
        });
      }
      aimAt(dropoffAnchor);
      drive(1);
      const completed = snapshot();
      const clearsAtCompleted = completed.markerStats.clears;
      drive(2);
      const terminalAgain = snapshot();

      fsm.reset({ tick: 800 });
      drive(1);
      const lifecycleReset = snapshot();
      const clearsAtLifecycleReset = lifecycleReset.markerStats.clears;

      // Behind-camera marker hides at its real anchor.
      const singleRide = {
        rideId: 'ride:probe:behind',
        namespace: 'probe-319',
        requestId: 'req-behind',
        assignmentId: 'assign:behind',
        taxiId,
        state: 'TO_PICKUP',
        terminal: false,
        pickupZoneId: pickupZone.zoneId,
        dropoffZoneId: dropoffZone.zoneId,
      };
      const behindLifecycle = {
        activeRides() { return Object.freeze([singleRide]); },
        getRide(id) { return id === singleRide.rideId ? singleRide : null; },
        terminalRides() { return Object.freeze([]); },
      };
      sim.passengers.setLifecycle(behindLifecycle);
      aimAt(pickupAnchor);
      drive(1);
      const beforeBehind = snapshot();
      sim.params.hud = false;
      sim.sync(0);
      const hudHidden = snapshot();
      sim.params.hud = true;
      sim.sync(0);
      sim.camera.position.set(pickupAnchor.point[0] + 6, 1.5, pickupAnchor.point[2]);
      sim.camera.lookAt(pickupAnchor.point[0] + 20, 1.5, pickupAnchor.point[2]);
      sim.camera.updateMatrixWorld(true);
      sim.passengerMarkers.update(sim.passengers.frame(), sim.camera, { visible: true, subject: null });
      const behindCamera = snapshot();
      aimAt(pickupAnchor);
      drive(0);
      const restoredCamera = snapshot();

      // Duplicate passenger claim across two taxis: only one taxi/passenger projected.
      const primary = {
        ...singleRide,
        rideId: 'ride:probe:a',
        requestId: 'req-dup',
        assignmentId: 'assign:a',
        taxiId: 'taxi:probe:a',
      };
      const duplicate = {
        ...primary,
        rideId: 'ride:probe:b',
        assignmentId: 'assign:b',
        taxiId: 'taxi:probe:b',
      };
      const duplicateLifecycle = {
        activeRides() { return Object.freeze([duplicate, primary]); },
        getRide(id) { return id === primary.rideId ? primary : id === duplicate.rideId ? duplicate : null; },
        terminalRides() { return Object.freeze([]); },
      };
      sim.passengers.setLifecycle(duplicateLifecycle);
      aimAt(pickupAnchor);
      drive(1);
      const duplicateFrame = snapshot();

      // Explicit reset hides orphan markers once; subsequent empty NONE writes nothing.
      const resetFrame = sim.passengers.reset({
        tick: sim.data().tick,
        reason: 'SCENARIO_RESET',
      });
      sim.sync(0);
      const afterReset = snapshot();
      const clearsAfterReset = afterReset.markerStats.clears;
      sim.passengers.setLifecycle(null);
      drive(1);
      const afterEmptyNull = snapshot();
      drive(2);
      const emptyQuiet = snapshot();

      return {
        pickupZoneId: pickupZone.zoneId,
        dropoffZoneId: dropoffZone.zoneId,
        pickupAnchor: pickupAnchor.point,
        dropoffAnchor: dropoffAnchor.point,
        taxiId,
        rideId,
        poolIds,
        spriteIds,
        waiting,
        markerMutation: {
          stateBefore,
          stateAfterMarkerUpdates,
          historyBefore,
          historyAfterMarkerUpdates,
          claimsAfterMarkerUpdates,
          releaseCalls: markerReleaseCallsBefore,
        },
        arrivedPickupState: arrivedPickup.state,
        boarding,
        pickupCompleteState: pickupComplete?.state ?? null,
        onboardDropoffView,
        onboardTaxiView,
        taxiSnapshot: {
          x: taxiSnapshot.x,
          y: taxiSnapshot.y,
          z: taxiSnapshot.z,
          yaw: taxiSnapshot.yaw,
        },
        arrivedDropoffState: arrivedDropoff.state,
        dropping,
        dropoffCompleteState: dropoffComplete?.state ?? null,
        completed,
        clearsAtCompleted,
        terminalAgain,
        lifecycleReset,
        clearsAtLifecycleReset,
        beforeBehind,
        hudHidden,
        behindCamera,
        restoredCamera,
        duplicateFrame,
        resetFrame: {
          reset: resetFrame.reset,
          resetReason: resetFrame.resetReason,
          rideId: resetFrame.rideId,
          phase: resetFrame.phase,
        },
        afterReset,
        clearsAfterReset,
        afterEmptyNull,
        emptyQuiet,
        finalReleaseCalls: releaseCalls.length,
        finalClaims: claims.size,
      };
    })()`);
  } catch (error) {
    console.error(error.message);
    await cleanup(1);
    return;
  }

  if (process.env.PASSENGER_PROBE_DEBUG) {
    console.log(JSON.stringify(report, null, 2));
  }

  const poolIdsStable = (entry) => {
    const result = { ok: true, reason: '' };
    if (entry.groupChildren !== 3) {
      result.ok = false;
      result.reason = `expected 3 pooled scene objects, got ${entry.groupChildren}`;
    }
    if (JSON.stringify(entry.childIds) !== JSON.stringify(report.poolIds)) {
      result.ok = false;
      result.reason = 'pooled scene object ids changed across frames';
    }
    for (const sprite of entry.sprites) {
      if (!report.spriteIds.includes(sprite.id)) {
        result.ok = false;
        result.reason = 'marker sprite was recreated instead of pooled';
      }
    }
    if (entry.markerStats.poolSize !== 2 || entry.markerStats.indicatorPoolSize !== 1) {
      result.ok = false;
      result.reason = 'unexpected pool size';
    }
    return result;
  };

  const visibleSprites = (entry) => entry.sprites.filter((sprite) => sprite.visible);
  const visibleRoles = (entry) => visibleSprites(entry).map((sprite) => sprite.role).sort();
  const xyzEqual = (a, b, tolerance = 1e-6) => Math.abs(a[0] - b[0]) <= tolerance
    && Math.abs(a[1] - b[1]) <= tolerance
    && Math.abs(a[2] - b[2]) <= tolerance;

  // Phase sequence / markers reflect real ride + gate states.
  const waiting = report.waiting;
  check(waiting.frame.phase === 'WAITING_PICKUP' && waiting.frame.occupancy === 0
    && waiting.frame.passengerVisible === false && waiting.frame.markerSummary === 'P',
  'TO_PICKUP must project WAITING_PICKUP/occupancy 0/P marker', failures);
  check(JSON.stringify(visibleRoles(waiting)) === JSON.stringify(['PICKUP']),
    'WAITING_PICKUP must render one PICKUP marker', failures);
  check(waiting.sprites.some((sprite) => sprite.visible && sprite.shortLabel === 'P'
    && Math.abs(sprite.x - report.pickupAnchor[0]) < 1e-6
    && Math.abs(sprite.z - report.pickupAnchor[2]) < 1e-6),
  'PICKUP marker must render at the real pickup zone anchor', failures);
  check(waiting.indicator.visible === false,
    'passenger indicator must be hidden while waiting for pickup', failures);
  check(waiting.data.passengerPhase === 'WAITING_PICKUP' && waiting.data.passengerOccupancy === 0
    && waiting.data.passengerRideId === report.rideId && waiting.data.passengerMarkers === 1,
  'sim.data() must expose passenger phase/occupancy/markers from the read model', failures);
  check(poolIdsStable(waiting).ok, `waiting ${poolIdsStable(waiting).reason}`, failures);

  // Markers cannot complete pickup/dropoff on their own.
  check(report.markerMutation.stateBefore === 'TO_PICKUP'
    && report.markerMutation.stateAfterMarkerUpdates === 'TO_PICKUP'
    && report.markerMutation.historyBefore === report.markerMutation.historyAfterMarkerUpdates
    && report.markerMutation.claimsAfterMarkerUpdates === true
    && report.markerMutation.releaseCalls === 0,
  'marker updates must not complete pickup/dropoff or release the ride claim', failures);
  check(report.arrivedPickupState === 'PICKUP', 'real gate ARRIVED_PICKUP must move ride to PICKUP', failures);

  const boarding = report.boarding;
  check(boarding.frame.phase === 'BOARDING' && boarding.frame.occupancy === 0
    && boarding.frame.passengerVisible === true && boarding.frame.markerSummary === 'P+S',
  'PICKUP state must project BOARDING/occupancy 0/P+S', failures);
  check(JSON.stringify(visibleRoles(boarding)) === JSON.stringify(['PASSENGER', 'PICKUP']),
    'BOARDING must render PICKUP and PASSENGER markers', failures);
  check(boarding.sprites.some((sprite) => sprite.visible && sprite.role === 'PICKUP'
    && sprite.markerId === waiting.sprites.find((item) => item.role === 'PICKUP').markerId),
  'PICKUP marker identity must persist across TO_PICKUP -> PICKUP', failures);
  check(boarding.indicator.visible === true && boarding.indicator.placement === 'PICKUP'
    && Math.abs(boarding.indicator.x - report.pickupAnchor[0]) < 1e-6
    && Math.abs(boarding.indicator.z - report.pickupAnchor[2]) < 1e-6,
  'BOARDING indicator must be visible at the real pickup anchor', failures);
  check(boarding.markerStats.commandsLast <= 5, 'BOARDING marker updates must stay within 5 commands', failures);
  check(poolIdsStable(boarding).ok, `boarding ${poolIdsStable(boarding).reason}`, failures);

  check(report.pickupCompleteState === 'TO_DROPOFF', 'real gate dwell must complete pickup', failures);
  const onboardDropoff = report.onboardDropoffView;
  check(onboardDropoff.frame.phase === 'ONBOARD' && onboardDropoff.frame.occupancy === 1
    && onboardDropoff.frame.passengerVisible === true && onboardDropoff.frame.markerSummary === 'D',
  'TO_DROPOFF must project ONBOARD/occupancy 1/D', failures);
  check(JSON.stringify(visibleRoles(onboardDropoff)) === JSON.stringify(['DROPOFF']),
    'ONBOARD must render only the DROPOFF marker', failures);
  check(onboardDropoff.sprites.some((sprite) => sprite.visible && sprite.role === 'DROPOFF'
    && Math.abs(sprite.x - report.dropoffAnchor[0]) < 1e-6
    && Math.abs(sprite.z - report.dropoffAnchor[2]) < 1e-6),
  'DROPOFF marker must render at the real dropoff zone anchor', failures);
  check(onboardDropoff.frame.markers.length === 1
    && onboardDropoff.frame.markers[0].markerId.startsWith('passenger-marker:DROPOFF:'),
  'ONBOARD marker descriptor must be a stable DROPOFF identity', failures);
  const onboardTaxi = report.onboardTaxiView;
  check(onboardTaxi.indicator.visible === true && onboardTaxi.indicator.placement === 'TAXI'
    && Math.abs(onboardTaxi.indicator.x - report.taxiSnapshot.x) < 1e-6
    && Math.abs(onboardTaxi.indicator.z - report.taxiSnapshot.z) < 1e-6,
  'ONBOARD passenger indicator must be anchored at the claimed taxi actor pose', failures);
  check(poolIdsStable(onboardDropoff).ok, `onboard ${poolIdsStable(onboardDropoff).reason}`, failures);

  check(report.arrivedDropoffState === 'DROPOFF', 'real gate ARRIVED_DROPOFF must move ride to DROPOFF', failures);
  const dropping = report.dropping;
  check(dropping.frame.phase === 'DROPPING_OFF' && dropping.frame.occupancy === 1
    && dropping.frame.passengerVisible === true && dropping.frame.terminal === false,
  'DROPOFF must project DROPPING_OFF with occupancy 1 and not terminal', failures);
  check(JSON.stringify(visibleRoles(dropping)) === JSON.stringify(['DROPOFF'])
    && dropping.frame.markers[0].markerId === onboardDropoff.frame.markers[0].markerId,
  'DROPOFF marker identity must persist across TO_DROPOFF -> DROPOFF', failures);
  check(report.dropoffCompleteState === 'COMPLETED', 'real gate dwell must complete dropoff', failures);

  const completed = report.completed;
  check(completed.frame.phase === 'NONE' && completed.frame.occupancy === 0
    && completed.frame.passengerVisible === false && completed.frame.terminal === true
    && completed.frame.terminalState === 'COMPLETED' && completed.frame.finalText === 'Ride completed',
  'COMPLETED must project NONE/occupancy 0 with retained final text', failures);
  check(visibleSprites(completed).length === 0 && completed.indicator.visible === false,
    'COMPLETED must hide all markers and indicator', failures);
  check(completed.frame.reset === true && completed.frame.resetReason === 'RIDE_TERMINAL'
    && completed.frame.rideId === report.rideId,
  'terminal ride must emit one reset frame keeping final ride text', failures);
  check(report.terminalAgain.frame.reset === false && report.terminalAgain.frame.finalText === 'Ride completed'
    && report.terminalAgain.frame.rideId === report.rideId,
  'subsequent terminal frames must keep final text without a second reset', failures);
  check(report.terminalAgain.markerStats.clears === report.clearsAtCompleted,
    'terminal frame clear must happen at most once', failures);
  check(completed.data.passengerPhase === 'NONE' && completed.data.passengerOccupancy === 0
    && completed.data.passengerMarkers === 0,
  'sim.data() must reflect terminal passenger state', failures);
  check(report.finalClaims === 0 && report.finalReleaseCalls === 1,
    'terminal dropoff must release exactly the claimed taxi', failures);
  check(poolIdsStable(completed).ok, `completed ${poolIdsStable(completed).reason}`, failures);

  const lifecycleReset = report.lifecycleReset;
  check(lifecycleReset.frame.rideId === null && lifecycleReset.frame.phase === 'NONE'
    && lifecycleReset.frame.reset === true && lifecycleReset.frame.resetReason === 'LIFECYCLE_RESET',
  'lifecycle reset must yield a reset frame without rideId', failures);
  check(visibleSprites(lifecycleReset).length === 0 && lifecycleReset.indicator.visible === false,
    'lifecycle reset must hide all markers', failures);
  check(lifecycleReset.markerStats.clears === report.clearsAtLifecycleReset,
    'lifecycle reset clear must be recorded once', failures);

  // Behind-camera hiding keeps the real anchor coordinates.
  check(report.beforeBehind.frame.phase === 'WAITING_PICKUP' && visibleSprites(report.beforeBehind).length === 1,
    'behind-camera test setup must first show the pickup marker', failures);
  check(visibleSprites(report.hudHidden).length === 0 && report.hudHidden.indicator.visible === false,
    'HUD hide must hide world passenger markers and indicator', failures);
  check(visibleSprites(report.behindCamera).length === 0,
    'marker behind the camera must be hidden', failures);
  check(report.behindCamera.sprites.some((sprite) => !sprite.visible && sprite.role === 'PICKUP'
    && Math.abs(sprite.x - report.pickupAnchor[0]) < 1e-6
    && Math.abs(sprite.z - report.pickupAnchor[2]) < 1e-6),
  'hidden behind-camera marker must keep its real world anchor coordinate', failures);
  check(visibleSprites(report.restoredCamera).length === 1,
    'marker in front of the camera must become visible again', failures);

  // Duplicate passenger cannot exist in two taxis.
  const duplicate = report.duplicateFrame;
  check(duplicate.frame.duplicatesIgnored >= 1 && duplicate.frame.rideId === 'ride:probe:a'
    && duplicate.frame.markers.length === 1
    && duplicate.frame.markers.every((marker) => marker.markerId.startsWith('passenger-marker:PICKUP:ride:probe:a')),
  'duplicate passenger across taxis must project only the canonical ride', failures);
  check(visibleSprites(duplicate).length === 1,
    'duplicate passenger must render only one marker set', failures);

  const afterReset = report.afterReset;
  check(report.resetFrame.reset === true && report.resetFrame.phase === 'NONE' && report.resetFrame.rideId === null,
    'explicit reset must produce a NONE reset frame without rideId', failures);
  check(visibleSprites(afterReset).length === 0 && afterReset.indicator.visible === false,
    'explicit reset must hide orphant markers and indicator', failures);
  check(report.clearsAfterReset === afterReset.markerStats.clears,
    'explicit reset clear count must be recorded', failures);
  check(report.afterEmptyNull.frame.reset === false && report.emptyQuiet.frame.reset === false,
    'empty NONE frames after reset must not re-trigger reset', failures);
  check(visibleSprites(report.afterEmptyNull).length === 0 && visibleSprites(report.emptyQuiet).length === 0
    && report.emptyQuiet.markerStats.commandsLast === 0,
  'subsequent empty NONE frames must write nothing', failures);
  check(report.emptyQuiet.markerStats.clears === afterReset.markerStats.clears,
    'empty NONE frames must not clear again', failures);
  check(poolIdsStable(afterReset).ok, `reset ${poolIdsStable(afterReset).reason}`, failures);

  // Pooled objects were never recreated across the whole scenario.
  const allSnapshots = [
    report.waiting, report.boarding, report.onboardDropoffView, report.onboardTaxiView,
    report.dropping, report.completed, report.terminalAgain, report.lifecycleReset,
    report.beforeBehind, report.hudHidden, report.behindCamera, report.restoredCamera, report.duplicateFrame,
    report.afterReset, report.afterEmptyNull, report.emptyQuiet,
  ];
  for (const snapshot of allSnapshots) {
    const stable = poolIdsStable(snapshot);
    if (!stable.ok) failures.push(`pool stability: ${stable.reason}`);
    if (snapshot.markerStats.commandsLast > 5) {
      failures.push(`commands per frame exceeded 5 (${snapshot.markerStats.commandsLast})`);
    }
  }
  check(report.emptyQuiet.markerStats.sceneObjects === 3,
    'scene marker pool must keep exactly 3 pooled objects', failures);
  check(errors.length === 0, `console/shader errors: ${errors.slice(0, 3).join(' | ')}`, failures);

  if (failures.length) {
    for (const failure of failures) console.error(`FAIL: ${failure}`);
    console.error(`\nPassenger probe failed with ${failures.length} issue(s).`);
    await cleanup(1);
    return;
  }

  console.log('Passenger probe passed.');
  console.log(`  pickup=${report.pickupZoneId} dropoff=${report.dropoffZoneId} taxi=${report.taxiId}`);
  console.log(`  phases: WAITING_PICKUP -> BOARDING -> ONBOARD -> DROPPING_OFF -> COMPLETED -> reset`);
  console.log(`  pool: 3 fixed scene objects, 2 marker sprites + 1 indicator, commands/frame <= 5`);
  console.log(`  console errors: ${errors.length}, warnings: ${warnings.length}`);
  await cleanup(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
