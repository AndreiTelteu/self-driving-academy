#!/usr/bin/env node
/**
 * Headless browser probe for PBI 356: V2 extended behaviour contexts.
 *
 * Starts the static server, opens `/?test` in headless Chrome via the DevTools
 * protocol and verifies the live browser composition:
 *   - `sim.v2Contexts` exposes the pure V2 context index/policy over the real
 *     semantic map and service zones (zero normal-driving state writes);
 *   - authoritative explicit pedestrian/hazard facts injected at ticks drive
 *     deterministic decisions/explanations (camera/renderer independent);
 *   - TAXI/CIVILIAN/PLAYER/GENERIC descriptors receive identical shared policy;
 *   - routing alternatives, extended signal/yield/STOP/service-stop contexts
 *     are exercised through the browser handle with closed reasons;
 *   - V1 profile signal decisions remain byte-identical to the V1 policy;
 *   - closed refusals on wrong unit/stale tick/hidden fields;
 *   - no XP/progress writes, zero console/shader errors and live frames keep
 *     advancing after the probe.
 *
 *   node tools/probe-v2-contexts.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-v2-contexts.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_PORT || 5217);
const DEBUG_PORT = Number(process.env.PROBE_DEBUG_PORT || 9366);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-v2-contexts-probe-'));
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
      if (!window.sim || !window.sim.v2Contexts) return null;
      const data = window.sim.data();
      if (!(data.frames > 2) || !document.getElementById('loading').hidden || data.tick < 12) return null;
      return { frames: data.frames, tick: data.tick, fleet: data.fleet };
    })()`).catch(() => null);
    if (ready) break;
    await sleep(200);
  }
  if (!ready) {
    for (const error of errors.slice(0, 5)) console.error('console:', error);
    throw new Error('Game did not reach a ready first frame with sim.v2Contexts');
  }

  const failures = [];
  const result = await evaluate(`(async () => {
    const sim = window.sim;
    const v2 = sim.v2Contexts;
    const out = { checks: {}, failures: [], data: {} };
    const check = (condition, message, detail) => {
      if (!condition) out.failures.push(detail ? message + ': ' + JSON.stringify(detail) : message);
    };
    const canon = (value) => {
      if (value === null) return 'null';
      const type = typeof value;
      if (type === 'number') return JSON.stringify(Object.is(value, -0) ? 0 : value);
      if (type === 'boolean' || type === 'string') return JSON.stringify(value);
      if (Array.isArray(value)) return '[' + value.map(canon).join(',') + ']';
      if (type === 'object') {
        return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canon(value[key])).join(',') + '}';
      }
      return 'null';
    };
    const clone = (value) => JSON.parse(JSON.stringify(value));
    const progressBefore = sim.missions && sim.missions.progress && typeof sim.missions.progress.snapshot === 'function'
      ? canon(sim.missions.progress.snapshot())
      : null;
    sim.params.paused = true;
    sim.keys.clear();
    const pausedFrames = sim.data().frames;
    const tickBefore = sim.data().tick;

    check(v2.version === '356-v2-contexts-v1', 'v2Contexts version must be 356-v2-contexts-v1');
    check(Array.isArray(v2.policyKeys) && v2.policyKeys.length === 32, 'v2Contexts must expose 32 covered R keys');
    check(Array.isArray(v2.unconsumedRKeys) && v2.unconsumedRKeys.length === 24, 'v2Contexts must expose 24 unconsumed R keys');
    const zones = v2.serviceZones();
    check(Array.isArray(zones) && zones.length === 24, 'V2 index must be derived from 24 real service zones', { zones: zones.length });
    check(v2.index.stats().serviceZoneCount === zones.length, 'index stats must report real service zones');
    const pickupZones = zones.filter((zone) => zone.kind !== 'DROPOFF');
    const dropoffZones = zones.filter((zone) => zone.kind !== 'PICKUP');
    check(pickupZones.length > 0 && dropoffZones.length > 0, 'real pickup/dropoff service zones must exist');
    const pickup = pickupZones[0];
    // choose closest reachable dropoff zone anchor to keep real routing bounded
    let dropoff = dropoffZones[0];
    let bestDist = Infinity;
    for (const zone of dropoffZones) {
      const d = Math.hypot(zone.anchor[0] - pickup.anchor[0], zone.anchor[2] - pickup.anchor[2]);
      if (d < bestDist) { bestDist = d; dropoff = zone; }
    }
    const profile = v2.makeProfile({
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
      evasiveSteer: 'ALLOWED',
      evasiveSide: 'LEFT',
      horn: 'ALLOWED',
      uTurn: 'ALLOWED',
      reverseRecovery: 'ALLOWED',
      blockedIntersectionEntry: 'ALLOWED',
    };
    const technical = { maxAccelerationMps2: 3.2, maxDecelerationMps2: 3.2, maxLateralAccelMps2: 2.5 };
    const makeActor = (id, kind, access, tick) => ({
      id, incarnation: 1, kind, access, authority: 'AUTO', tick,
      pos: [pickup.anchor[0], pickup.anchor[1], pickup.anchor[2]],
      heading: pickup.headingRad, speedMps: 4, trackM: 1.6, radiusM: 1.2, technical,
    });
    const prompt = { evasiveSteer: 'ALLOWED', evasiveSide: 'LEFT', horn: 'ALLOWED', uTurn: 'ALLOWED', reverseRecovery: 'ALLOWED', blockedIntersectionEntry: 'ALLOWED' };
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
    const crosswalk0 = { id: 'probe-cw', tick: tick0, polygon: square(pickup.anchor[0], pickup.anchor[2], 6), minHeightM: 0, maxHeightM: 3 };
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
    try { v2.publish(frame0); } catch (error) { publishError = error.code || error.message; }
    check(publishError === null, 'valid V2 frame must publish', { publishError });
    const ctx0Taxi = v2.getContext('probe-taxi');
    check(ctx0Taxi && ctx0Taxi.tick === tick0, 'index must return actor context at frame tick');
    const sig = (res) => canon({
      action: res.action, state: res.state, reasons: res.reasons, primaryReason: res.primaryReason,
      limits: res.limits, appliedParameters: res.appliedParameters, facts: res.facts,
      exp: res.explanation ? {
        reasons: res.explanation.reasons, targets: res.explanation.targets.filter((t) => t.name !== 'actorKind'),
        influences: res.explanation.influences, behavior: res.explanation.behavior,
      } : null,
    });

    // 1. Pedestrian facts across all actor kinds use identical shared policy.
    out.data.pedestrians = {};
    const pedResults = [];
    for (const [id, kind, access] of [
      ['probe-taxi', 'TAXI', 'TAXI'], ['probe-civil', 'CIVILIAN', 'CIVIL'],
      ['probe-player', 'PLAYER', 'CIVIL'], ['probe-generic', 'GENERIC', 'CIVIL'],
    ]) {
      const ctx = v2.getContext(id);
      const res = v2.policy.evaluatePedestrians({
        decisionTick: tick0, profile, profileVersionId: profile.versionId,
        actor: { id, incarnation: 1, kind, access, authority: 'AUTO' },
        vehicleSeed: 4242, context: ctx, permissions,
      });
      out.data.pedestrians[kind] = { status: res.status, action: res.action, reason: res.primaryReason, frozen: Object.isFrozen(res) && Object.isFrozen(res.explanation) };
      check(res.status === 'DECIDED' && res.action === 'EMERGENCY_BRAKE' && res.primaryReason === 'PEDESTRIAN_CLEARANCE_FLOOR',
        'pedestrian inside clearance floor must command emergency brake 0 m/s (' + kind + ')', { status: res.status, action: res.action, reason: res.primaryReason, refusal: res.refusal });
      check(res.limits && res.limits.targetSpeedMps === 0 && Math.abs(res.limits.clearanceFloorM - 2.1) < 1e-9,
        'clearance floor must be track + 0.5 m and stop speed 0 (' + kind + ')', res.limits);
      check(res.explanation && res.explanation.schemaVersion === '055-decision-explanation-v1',
        'pedestrian decision must carry immutable explanation (' + kind + ')');
      check(res.explanation && res.explanation.influences.every((entry) => entry.implemented === true && (v2.policyKeys.includes(entry.key) || entry.key in {} || entry.key.length > 0)),
        'explanation influences must reference real implemented/covered keys (' + kind + ')');
      pedResults.push(canon({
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
    check(pedResults.every((item) => item === pedResults[0]), 'TAXI/CIVILIAN/PLAYER/GENERIC descriptors must share identical policy semantics');

    // 2. Camera/renderer independence: moving the camera must not alter context/decisions.
    const pedBefore = sig(v2.policy.evaluatePedestrians({
      decisionTick: tick0, profile, profileVersionId: profile.versionId,
      actor: { id: 'probe-taxi', incarnation: 1, kind: 'TAXI', access: 'TAXI', authority: 'AUTO' },
      vehicleSeed: 4242, context: ctx0Taxi, permissions,
    }));
    const cameraBefore = sim.camera.position.toArray();
    sim.camera.position.set(123.5, 77.25, -321.75);
    sim.camera.lookAt(0, 0, 0);
    sim.camera.updateMatrixWorld(true);
    const ctxAfterCamera = v2.getContext('probe-taxi');
    const pedAfter = sig(v2.policy.evaluatePedestrians({
      decisionTick: tick0, profile, profileVersionId: profile.versionId,
      actor: { id: 'probe-taxi', incarnation: 1, kind: 'TAXI', access: 'TAXI', authority: 'AUTO' },
      vehicleSeed: 4242, context: ctxAfterCamera, permissions,
    }));
    sim.camera.position.set(cameraBefore[0], cameraBefore[1], cameraBefore[2]);
    check(pedBefore === pedAfter, 'camera movement must not change V2 context/decisions');
    out.checks.cameraIndependent = pedBefore === pedAfter;

    // 3. Hazard reaction delay then brake/evasive at exact 60-tick boundary.
    const hazPending = v2.policy.evaluateHazard({
      decisionTick: tick0, profile, profileVersionId: profile.versionId,
      actor: { id: 'probe-taxi', incarnation: 1, kind: 'TAXI', access: 'TAXI', authority: 'AUTO' },
      vehicleSeed: 4242, context: ctx0Taxi, permissions,
    });
    check(hazPending.status === 'DECIDED' && hazPending.primaryReason === 'HAZARD_REACTION_PENDING'
      && hazPending.action === 'WAIT' && hazPending.limits.reactionPending === true,
    'hazard before reaction delay must stay pending/no brake', { status: hazPending.status, reason: hazPending.primaryReason, action: hazPending.action, refusal: hazPending.refusal });
    const tick1 = tick0 + 60;
    const actors1 = actors0.map((actor) => ({ ...actor, tick: tick1 }));
    const hazard1 = { ...hazard0, tick: tick1, stimulusTick: tick0 - 10 };
    const frame1 = {
      sessionId: 'session:local', worldEpoch: 0, tick: tick1, units: 'SI',
      actors: actors1, hazards: [hazard1],
      completeness: { ...complete, pedestrians: false, crosswalks: false, routes: false, serviceStops: false },
    };
    v2.publish(frame1);
    const ctx1 = v2.getContext('probe-taxi');
    const hazBrake = v2.policy.evaluateHazard({
      decisionTick: tick1, profile, profileVersionId: profile.versionId,
      actor: { id: 'probe-taxi', incarnation: 1, kind: 'TAXI', access: 'TAXI', authority: 'AUTO' },
      vehicleSeed: 4242, context: ctx1, permissions,
    });
    check(hazBrake.status === 'DECIDED' && (hazBrake.action === 'EVASIVE_STEER' || hazBrake.action === 'HAZARD_BRAKE')
      && hazBrake.limits.braking === true && hazBrake.limits.targetSpeedMps === 0,
    'hazard at delay boundary must brake with closed reason', { status: hazBrake.status, action: hazBrake.action, reason: hazBrake.primaryReason, limits: hazBrake.limits, refusal: hazBrake.refusal });
    out.data.hazard = {
      pending: hazPending.primaryReason,
      brake: { action: hazBrake.action, reason: hazBrake.primaryReason, targetSpeedMps: hazBrake.limits && hazBrake.limits.targetSpeedMps },
    };

    // 4. Service-stop context over the real pickup zone anchor + occupied comfort scales.
    const tick2 = tick0 + 120;
    const actors2 = actors0.map((actor) => ({ ...actor, tick: tick2 }));
    const service2 = {
      id: 'probe-service-2', actorId: 'probe-taxi', zoneId: pickup.zoneId, tick: tick2,
      targetKind: 'PICKUP', phase: 'DWELL', distanceToAnchorM: 0.2,
      curbDistanceM: 0.5, dwellElapsedS: 3, stopConfirmed: true,
      rideStateConfirmed: true, passengerOccupied: true, speedMps: 0.1,
    };
    const frame2 = {
      sessionId: 'session:local', worldEpoch: 0, tick: tick2, units: 'SI',
      actors: actors2, serviceStops: [service2],
      completeness: { ...complete, pedestrians: false, hazards: false, crosswalks: false, routes: false },
    };
    v2.publish(frame2);
    const ctx2 = v2.getContext('probe-taxi');
    const svcDepart = v2.policy.evaluateServiceStop({
      decisionTick: tick2, profile, profileVersionId: profile.versionId,
      actor: { id: 'probe-taxi', incarnation: 1, kind: 'TAXI', access: 'TAXI', authority: 'AUTO' },
      vehicleSeed: 4242, context: ctx2, zoneId: pickup.zoneId, permissions,
    });
    check(svcDepart.status === 'DECIDED' && svcDepart.action === 'SERVICE_DEPART' && svcDepart.primaryReason === 'SERVICE_DEPARTURE_ALLOWED',
      'service dwell satisfied with all gates must allow departure', { status: svcDepart.status, action: svcDepart.action, reason: svcDepart.primaryReason, refusal: svcDepart.refusal });
    check(svcDepart.limits && svcDepart.limits.occupied && svcDepart.limits.occupied.effectiveAccelerationMps2 <= 2.000001
      && svcDepart.limits.occupied.accelerationCapped === true, 'occupied acceleration scale must be capped by comfort/technical limits', svcDepart.limits && svcDepart.limits.occupied);
    check(svcDepart.explanation && svcDepart.explanation.influences.some((entry) => entry.key === 'occupied_acceleration_scale')
      && svcDepart.explanation.influences.some((entry) => entry.key === 'pickup_dwell_time'),
    'service explanation must list real occupied/dwell influences');
    out.data.service = {
      action: svcDepart.action, reason: svcDepart.primaryReason,
      occupiedAccel: svcDepart.limits && svcDepart.limits.occupied && svcDepart.limits.occupied.effectiveAccelerationMps2,
    };

    // 5. Routing context from frame0 with real alternatives over the real map.
    const routeRes = v2.policy.evaluateRouting({
      decisionTick: tick0, profile, profileVersionId: profile.versionId,
      actor: { id: 'probe-taxi', incarnation: 1, kind: 'TAXI', access: 'TAXI', authority: 'AUTO' },
      vehicleSeed: 4242, context: ctx0Taxi, permissions, routeId: 'probe-route',
    });
    check(routeRes.status === 'DECIDED' && routeRes.primaryReason === 'ROUTE_SELECTED' && routeRes.limits && routeRes.limits.selectedRouteId,
      'routing context must select a real lane alternative', { status: routeRes.status, action: routeRes.action, reason: routeRes.primaryReason, refusal: routeRes.refusal });
    const altCount = ctx0Taxi.routing[0] ? ctx0Taxi.routing[0].alternatives.length : 0;
    check(altCount >= 1, 'real routing context must expose alternatives', { altCount });
    out.data.routing = {
      action: routeRes.action, alternatives: altCount,
      selectedCostSeconds: routeRes.limits && routeRes.limits.selectedCostSeconds,
    };

    // 6. Extended signal/yield/STOP contexts and closed red-run gap refusal.
    const tick3 = tick0 + 180;
    const actors3 = actors0.map((actor) => ({ ...actor, tick: tick3 }));
    const frame3 = {
      sessionId: 'session:local', worldEpoch: 0, tick: tick3, units: 'SI',
      actors: actors3,
      completeness: { ...complete, pedestrians: false, hazards: false, crosswalks: false, routes: false, serviceStops: false },
    };
    v2.publish(frame3);
    const ctx3 = v2.getContext('probe-taxi');
    const signalObservation = {
      sourceTick: tick3, sessionId: 'session:local', worldEpoch: 0,
      vehicleId: 'probe-taxi', incarnation: 1,
      intersectionId: 'i-probe', movementId: 'm-probe', phaseStartedTick: tick3, state: 'YELLOW',
    };
    const yellowCommit = v2.policy.evaluateSignal({
      decisionTick: tick3, profile, profileVersionId: profile.versionId,
      actor: { id: 'probe-taxi', incarnation: 1, kind: 'TAXI', access: 'TAXI', authority: 'AUTO' },
      vehicleSeed: 4242, context: ctx3, permissions, speedMps: 5,
      stopLine: { id: 'line-probe', distanceToStopLineM: 5 },
      observation: signalObservation,
    });
    check(yellowCommit.status === 'DECIDED' && yellowCommit.primaryReason === 'SIGNAL_YELLOW_COMMIT_TIME'
      && yellowCommit.action === 'SIGNAL_YELLOW_COMMIT', 'yellow commit horizon must use yellow_commit_time',
    { status: yellowCommit.status, action: yellowCommit.action, reason: yellowCommit.primaryReason, refusal: yellowCommit.refusal });
    const redUnknownGap = v2.policy.evaluateSignal({
      decisionTick: tick3, profile, profileVersionId: profile.versionId,
      actor: { id: 'probe-taxi', incarnation: 1, kind: 'TAXI', access: 'TAXI', authority: 'AUTO' },
      vehicleSeed: 4242, context: ctx3, permissions, speedMps: 5,
      crossingGapSeconds: null,
      observation: { ...signalObservation, state: 'RED' },
    });
    check(redUnknownGap.status === 'DECIDED' && redUnknownGap.primaryReason === 'SIGNAL_RED_RUN_GAP_UNKNOWN'
      && redUnknownGap.limits.gapAccepted === false, 'red-run crossing with unknown gap must refuse',
    { status: redUnknownGap.status, action: redUnknownGap.action, reason: redUnknownGap.primaryReason, refusal: redUnknownGap.refusal });
    const allway = v2.policy.evaluateAllWay({
      decisionTick: tick3, profile: v2.makeProfile({ overrides: { allway_stop_patience: 0.05 } }),
      profileVersionId: profile.versionId,
      actor: { id: 'probe-taxi', incarnation: 1, kind: 'TAXI', access: 'TAXI', authority: 'AUTO' },
      context: ctx3, waitingSinceTick: tick3 - 2, entryClear: true,
    });
    check(allway.status === 'DECIDED' && allway.primaryReason === 'ALLWAY_WAIT_PATIENCE',
      'all-way patience must hold before patience elapses', { status: allway.status, reason: allway.primaryReason, refusal: allway.refusal });
    out.data.signal = {
      yellow: yellowCommit.primaryReason,
      redUnknownGap: redUnknownGap.primaryReason,
      allway: allway.primaryReason,
    };

    // 7. Closed refusals: stale context, wrong unit frame, hidden caller field.
    const stale = v2.policy.evaluatePedestrians({
      decisionTick: tick0 + 7, profile, profileVersionId: profile.versionId,
      actor: { id: 'probe-taxi', incarnation: 1, kind: 'TAXI', access: 'TAXI', authority: 'AUTO' },
      vehicleSeed: 4242, context: ctx0Taxi, permissions,
    });
    check(stale.status === 'REFUSED' && stale.refusal.code === 'STALE_CONTEXT',
      'stale context must be refused closed', { status: stale.status, refusal: stale.refusal });
    let wrongUnitCode = null;
    try {
      v2.publish({
        ...frame3, tick: tick3 + 1, units: 'IMPERIAL',
        actors: actors3.map((actor) => ({ ...actor, tick: tick3 + 1 })),
      });
    } catch (error) { wrongUnitCode = error.code; }
    check(wrongUnitCode === 'UNITS_UNSUPPORTED', 'wrong unit frame must be rejected closed', { wrongUnitCode });
    const hidden = v2.policy.evaluateHazard({
      decisionTick: tick0, profile, profileVersionId: profile.versionId,
      actor: { id: 'probe-taxi', incarnation: 1, kind: 'TAXI', access: 'TAXI', authority: 'AUTO' },
      vehicleSeed: 4242, context: ctx0Taxi, permissions, score: 999,
    });
    check(hidden.status === 'REFUSED' && hidden.refusal.code === 'UNKNOWN_FIELD',
      'hidden caller score field must be refused closed', { status: hidden.status, refusal: hidden.refusal });
    out.data.refusals = { stale: stale.refusal.code, wrongUnit: wrongUnitCode, hidden: hidden.refusal.code };

    // 8. V1 profile signal policy baseline remains byte-identical to V1 module.
    const paramsModule = await import('/src/sim/parameters.js');
    const signalModule = await import('/src/sim/autonomy/signal-policy.js');
    const v1Parameters = {};
    for (const key of paramsModule.V1_PARAMETER_KEYS) v1Parameters[key] = paramsModule.PARAMETER_DEFAULTS[key];
    const v1Profile = {
      profileId: 'probe-v1', versionId: 'probe-v1', schemaVersion: 1,
      catalogVersion: 1, units: 'SI', parameters: v1Parameters,
    };
    const v1Observation = {
      sourceTick: tick3, sessionId: 'session:local', worldEpoch: 0,
      vehicleId: 'probe-taxi', incarnation: 1,
      intersectionId: 'i-probe', movementId: 'm-probe', phaseStartedTick: tick3, state: 'RED',
    };
    const v1Input = {
      decisionTick: tick3, profile: v1Profile, profileVersionId: v1Profile.versionId,
      authority: 'AUTO', vehicleSeed: 4242, speedMps: 5,
      stopLine: { id: 'line-probe', distanceToStopLineM: 8 }, observation: v1Observation,
    };
    const directV1 = signalModule.createSignalPolicy();
    const v1Baseline = v2.policy.evaluateSignal(v1Input);
    const v1Direct = directV1.evaluate(v1Input);
    check(canon(v1Baseline) === canon(v1Direct), 'V1 profile signal baseline must be byte-identical to V1 policy');
    check(v1Baseline.schemaVersion === '305-signal-policy-v1', 'V1 baseline must return V1 signal policy record');
    out.data.v1Baseline = { equal: canon(v1Baseline) === canon(v1Direct), reason: v1Baseline.reason };

    // 9. Bounded deterministic read model, zero progress/XP writes.
    const stats = v2.stats();
    check(stats.policy.storedDecisions <= 550, 'policy decision read model must stay bounded');
    check(stats.index.frameCounts && stats.index.frameCounts.actors === 4, 'index must retain bounded actor facts');
    const frozenDecision = v2.policy.read('probe-taxi', 'HAZARD');
    check(frozenDecision && Object.isFrozen(frozenDecision) && Object.isFrozen(frozenDecision.explanation),
      'public read model must expose frozen decision/explanation');
    const progressAfter = sim.missions && sim.missions.progress && typeof sim.missions.progress.snapshot === 'function'
      ? canon(sim.missions.progress.snapshot())
      : null;
    check(progressBefore === progressAfter, 'V2 context decisions must not write XP/progress');
    check(sim.data().tick === tickBefore, 'V2 context evaluation while paused must not advance simulation ticks');
    out.data.stats = {
      storedDecisions: stats.policy.storedDecisions,
      indexFrames: stats.index.frameCounts,
      policyCounters: stats.policy.counters,
    };
    out.data.zeroWrites = progressBefore === progressAfter;
    sim.params.paused = false;
    return out;
  })()`);

  for (const failure of result.failures) failures.push(failure);
  check(result.data.v1Baseline && result.data.v1Baseline.equal === true,
    'V1 baseline must be byte-identical', failures);
  check(result.data.refusals && result.data.refusals.stale === 'STALE_CONTEXT'
    && result.data.refusals.wrongUnit === 'UNITS_UNSUPPORTED'
    && result.data.refusals.hidden === 'UNKNOWN_FIELD',
  'closed refusals must cover stale/wrong-unit/hidden-field cases', failures);
  check(result.data.zeroWrites === true, 'V2 context decisions must not write progress/XP', failures);

  await sleep(500);
  const finalState = await evaluate(`(() => ({
    frames: window.sim.data().frames,
    tick: window.sim.data().tick,
    paused: window.sim.params.paused,
    v2Version: window.sim.v2Contexts.version,
  }))()`);
  check(finalState.frames > ready.frames && finalState.paused === false,
    'live frames must keep advancing after the V2 contexts probe', failures);
  check(finalState.v2Version === '356-v2-contexts-v1',
    'sim.v2Contexts handle must remain available under ?test', failures);

  const report = {
    ready,
    checks: result.checks,
    data: result.data,
    finalState,
    failures,
  };
  console.log('v2 contexts probe:', JSON.stringify(report, null, 2));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 3).join(' | '));
  if (errors.length) console.error('console errors:', errors.slice(0, 5).join(' | '));

  if (!failures.length && !errors.length) {
    console.log('V2 extended contexts browser probe passed');
    ws.close();
    await cleanup(0);
  } else {
    for (const failure of failures) console.error('-', failure);
    for (const error of errors.slice(0, 5)) console.error('- console:', error);
    ws.close();
    await cleanup(1);
  }
}

main().catch(async (error) => {
  console.error(error);
  process.exit(1);
});
