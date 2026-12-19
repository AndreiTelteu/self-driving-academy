#!/usr/bin/env node
/**
 * Headless browser probe for PBI 353: destructible decor, play zones, state
 * machine, obstacle query, structural protection, idempotent events, world
 * reset and decor snapshot/restore in the real `/?test` composition.
 *
 * Starts the static server, opens `/?test` in an isolated headless Chrome
 * profile (fresh temporary user-data-dir = isolated IndexedDB/profile), and
 * verifies through the real `sim.destructible` handle:
 *   - real layout-derived zones (SKID_PARKING/RAMP/DEMOLITION_ALLEY) with 35
 *     objects, six archetypes, every-fourth chain packs, 3 intro points and
 *     2 routes per zone and the three edge policies;
 *   - explicit-tick INTACT -> MOVED -> BROKEN impacts with real vehicle
 *     reaction, infinite-impulse blocking object in queryObstacles/obstacleFrame
 *     independent of camera pose, and idempotent DESTRUCTIBLE_BROKEN event with
 *     real player instigator credit (AI impact never fabricates player credit);
 *   - structural building/road/intersection/STOP-line/signal-head refusals keep
 *     the layout intact;
 *   - world reset increments generation, reopens objects, clears fragments and
 *     live colliders, is idempotent at same tick and writes zero XP/ledger/settings;
 *   - checksummed decor snapshot capture/tamper/foreign rejection/restore opens
 *     a new generation, and the PBI 340 checkpoint adapter captures a bound slot;
 *   - sealed replay preserves DESTRUCTIBLE_BROKEN/WORLD_RESET order with zero
 *     simulation/physics/policy/award/learning artifacts and no live mutation;
 *   - zero console/runtime/shader errors and the app keeps rendering.
 *
 *   node tools/probe-destructible.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-destructible.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_DESTRUCTIBLE_PORT || 5238);
const DEBUG_PORT = Number(process.env.PROBE_DESTRUCTIBLE_DEBUG_PORT || 9375);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-destructible-probe-'));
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
  const waitForSim = async (timeoutMs = 120000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (errors.length) return null;
      const ready = await evaluate(`(() => {
        if (!window.sim || !window.sim.destructible) return null;
        const data = window.sim.data();
        if (!(data.frames > 2 || (window.sim.params.paused && data.frames >= 1))
          || !document.getElementById('loading').hidden) return null;
        if (!window.sim.checkpoints || !window.sim.decorCheckpointAdapter) return null;
        return { frames: data.frames, tick: data.tick };
      })()`).catch(() => null);
      if (ready) return ready;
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
    throw new Error('Game did not reach a ready first frame with destructible handles');
  }
  const failures = [];

  const scenario = await evaluate(`(() => {
    const sim = window.sim;
    const d = sim.destructible;
    const canonical = (value) => JSON.stringify(value);
    const step = (count = 1) => {
      for (let index = 0; index < count; index += 1) {
        sim.params.paused = false;
        sim.advance(1 / 120);
        sim.params.paused = true;
      }
    };
    sim.params.paused = true;
    sim.pause(true);
    sim.keys.clear();
    sim.controls.gas = 0;
    sim.controls.brake = 0;
    sim.controls.turn = 0;
    sim.controls.handbrake = 0;
    step(4);
    sim.params.paused = true;
    const startTick = sim.data().tick;
    const progressBefore = canonical(sim.missions.progress.snapshot());
    const ledgerBefore = canonical(sim.economy.ledger.snapshot());
    const settingsBefore = canonical(sim.settings.snapshot());

    // 1. Real layout-derived zones and generated objects.
    const zones = d.zones();
    const objects = d.objects();
    const kinds = zones.map((zone) => zone.kind).sort();
    const policies = Object.fromEntries(zones.map((zone) => [zone.kind, zone.edgePolicy]));
    const zoneShape = zones.map((zone) => ({
      introPoints: zone.introPoints.length,
      routes: zone.routes.length,
    }));
    const packs = objects.filter((object) => object.chainPack);
    const layout = {
      mapId: d.layoutFacts.mapId,
      graphVersion: d.layoutFacts.graphVersion,
      laneCount: d.layoutFacts.laneCount,
      intersectionCount: d.layoutFacts.intersectionCount,
      sidewalkCount: d.layoutFacts.sidewalkCount,
      selected: d.layoutFacts.selected,
    };
    const layoutOk = zones.length === 3
      && canonical(kinds) === canonical(['DEMOLITION_ALLEY', 'RAMP', 'SKID_PARKING'])
      && policies.SKID_PARKING === 'REDIRECT_TO_ENTRY'
      && policies.RAMP === 'CONTINUE_IN_LANE'
      && policies.DEMOLITION_ALLEY === 'STOP_AT_EDGE'
      && zoneShape.every((entry) => entry.introPoints === 3 && entry.routes === 2)
      && zones.find((zone) => zone.kind === 'RAMP').ramp.lengthM === 12
      && zones.find((zone) => zone.kind === 'RAMP').ramp.widthM === 3.2
      && zones.find((zone) => zone.kind === 'RAMP').ramp.heightM === 0.6
      && objects.length === 35
      && new Set(objects.map((object) => object.archetype)).size === 6
      && packs.length === 8
      && packs.every((object) => object.slot % 4 === 0)
      && objects.every((object) => (object.slot % 4 === 0) === object.chainPack)
      && zones.find((zone) => zone.kind === 'RAMP').source.lengthM >= 60
      && zones.find((zone) => zone.kind === 'DEMOLITION_ALLEY').source.lengthM >= 24
      && layout.intersectionCount > 0 && layout.laneCount > 0 && layout.sidewalkCount > 0;

    // 2. Explicit-tick INTACT -> MOVED -> BROKEN with reaction and event.
    const target = objects.find((object) => !object.chainPack);
    const moveImpulse = target.moveImpulseNs + 0.01;
    const moveTick = sim.data().tick;
    const moved = d.applyImpact({
      objectId: target.objectId,
      impulseNs: moveImpulse,
      tick: moveTick,
      mode: 'MANUAL',
      instigator: { type: 'VEHICLE', id: 'vehicle:hero:0', driverKind: 'PLAYER' },
      vehicleMassKg: 1400,
      direction: { x: 1, z: 0 },
      incidentId: 'probe-move',
    });
    const expectedReaction = Math.min(moveImpulse, target.massKg * 12) / 1400;
    const movedObject = d.object(target.objectId);
    const obstacleNear = d.queryObstacles({
      centerM: [movedObject.x, 0, movedObject.z],
      radiusM: 3,
    });
    const obstacleBeforeCamera = canonical(obstacleNear.entities);
    // Change camera pose arbitrarily; obstacle queries must not depend on it.
    const cameraPoseBefore = { x: sim.camera.position.x, y: sim.camera.position.y, z: sim.camera.position.z };
    const camBefore = sim.params.cam;
    sim.params.cam = (sim.params.cam + 1) % 6;
    sim.camera.position.set(240, 60, -240);
    sim.camera.lookAt(0, 0, 0);
    const obstacleAfterCamera = d.queryObstacles({
      centerM: [movedObject.x, 0, movedObject.z],
      radiusM: 3,
    });
    const obstacleFrameContains = d.obstacleFrame().some((entry) => entry.id === target.objectId);
    sim.camera.position.set(cameraPoseBefore.x, cameraPoseBefore.y, cameraPoseBefore.z);
    sim.params.cam = camBefore;

    step(1);
    const breakTick = sim.data().tick;
    const movedStateBeforeBreak = d.object(target.objectId).state;
    const broken = d.applyImpact({
      objectId: target.objectId,
      impulseNs: target.breakImpulseNs + 10,
      tick: breakTick,
      mode: 'MANUAL',
      instigator: { type: 'VEHICLE', id: 'vehicle:hero:0', driverKind: 'PLAYER' },
      vehicleMassKg: 1400,
      direction: { x: 1, z: 0 },
      incidentId: 'probe-break',
    });
    const duplicateImpact = d.applyImpact({
      objectId: target.objectId,
      impulseNs: target.breakImpulseNs + 10,
      tick: breakTick,
      mode: 'AUTO',
      instigator: { type: 'VEHICLE', id: 'vehicle:hero:0', driverKind: 'PLAYER' },
      vehicleMassKg: 1400,
      incidentId: 'probe-break-dup',
    });
    const brokenEvents = sim.events.recentEvents(500).filter((event) => event.type === 'DESTRUCTIBLE_BROKEN'
      && event.payload.objectId === target.objectId);
    const event = broken.events[0] || null;
    const fragmentsAfterBreak = d.fragments().length;
    const statsPublishedAtBreak = d.stats().events.published;
    const obstacleAfterBreak = d.queryObstacles({
      centerM: [movedObject.x, 0, movedObject.z],
      radiusM: 3,
    }).entities.some((entry) => entry.id === target.objectId);
    const duplicateEventCount = sim.events.recentEvents(500).filter((entry) => entry.type === 'DESTRUCTIBLE_BROKEN'
      && entry.payload.objectId === target.objectId).length;

    // AI impact credit check on a second non-pack object.
    const aiTarget = objects.find((object) => !object.chainPack && object.objectId !== target.objectId);
    step(1);
    const aiBroken = d.applyImpact({
      objectId: aiTarget.objectId,
      impulseNs: aiTarget.breakImpulseNs + 1,
      tick: sim.data().tick,
      mode: 'MANUAL',
      instigator: { type: 'VEHICLE', id: 'taxi:probe-ai', driverKind: 'AI' },
      vehicleMassKg: 1400,
      incidentId: 'probe-ai',
    });

    // 3. Structural exclusions refused and layout unchanged.
    const structuralTick = sim.data().tick;
    const brokenBeforeStructural = d.stats().objects.broken;
    const publishedBeforeStructural = d.stats().events.published;
    const structuralIds = [
      'building:probe-tower',
      'road:probe-road',
      'lane:probe-lane',
      'intersection:probe-junction',
      'stop-line:probe-stop',
      'signal-head:probe-signal',
      d.structuralIds[0],
    ];
    const structuralResponses = structuralIds.map((objectId) => d.applyImpact({
      objectId,
      impulseNs: 1e6,
      tick: structuralTick,
      mode: 'MANUAL',
      instigator: { type: 'VEHICLE', id: 'vehicle:hero:0', driverKind: 'PLAYER' },
    }));
    const brokenAfterStructural = d.stats().objects.broken;
    const publishedAfterStructural = d.stats().events.published;

    // 4. World reset: generation increment, reopen, clear, idempotent, zero writes.
    const beforeResetStats = d.stats();
    const resetTick = sim.data().tick;
    const reset = d.worldReset({ tick: resetTick, reason: 'SCENARIO_RESET', resetId: 'probe-reset' });
    const repeatReset = d.worldReset({ tick: resetTick, reason: 'SCENARIO_RESET', resetId: 'probe-reset' });
    const afterResetStats = d.stats();
    const progressAfterReset = canonical(sim.missions.progress.snapshot());
    const ledgerAfterReset = canonical(sim.economy.ledger.snapshot());
    const settingsAfterReset = canonical(sim.settings.snapshot());

    // 5. Decor snapshot tamper/foreign/restore + new generation.
    const initialSnapshotResult = d.captureDecorSnapshot();
    const initialSnapshot = initialSnapshotResult.snapshot;
    step(1);
    const snapshotBreakTick = sim.data().tick;
    const snapshotTarget = d.objects().find((object) => !object.chainPack);
    d.applyImpact({
      objectId: snapshotTarget.objectId,
      impulseNs: snapshotTarget.breakImpulseNs + 1,
      tick: snapshotBreakTick,
      mode: 'AUTO',
      instigator: { type: 'VEHICLE', id: 'vehicle:hero:0', driverKind: 'PLAYER' },
    });
    const brokenBeforeTamper = d.stats().objects.broken;
    const tampered = JSON.parse(JSON.stringify(initialSnapshot));
    tampered.objects[0].damage = 0.77;
    const tamperedRestore = d.restoreDecorSnapshot(tampered, { tick: snapshotBreakTick });
    const foreignRestore = d.restoreDecorSnapshot(initialSnapshot, {
      tick: snapshotBreakTick,
      expected: { sessionId: 'session:foreign', sessionKind: 'ACADEMY', worldEpoch: 0 },
    });
    const brokenAfterTamper = d.stats().objects.broken;
    const generationBeforeRestore = d.generation;
    const restored = d.restoreDecorSnapshot(initialSnapshot, { tick: snapshotBreakTick });
    const brokenAfterRestore = d.stats().objects.broken;
    const fragmentsAfterRestore = d.stats().fragments.active;
    const adapter = sim.decorCheckpointAdapter;
    const adapterSlot = adapter.capture();
    const adapterValidate = adapter.validate(adapterSlot, {
      sessionId: 'session:local',
      sessionKind: 'ACADEMY',
      worldEpoch: 0,
      record: { sessionId: 'session:local', sessionKind: 'ACADEMY', worldEpoch: 0 },
    });
    const checkpointCapture = sim.checkpoints.service.captureAtTick(sim.data().tick, { atBoundary: true });
    const checkpointDecorSlot = checkpointCapture.ok === true
      && checkpointCapture.record.snapshot.slots.decor
      ? {
        sessionId: checkpointCapture.record.snapshot.slots.decor.sessionId,
        worldEpoch: checkpointCapture.record.snapshot.slots.decor.worldEpoch,
        objects: checkpointCapture.record.snapshot.slots.decor.objects.length,
        checksum: checkpointCapture.record.snapshot.slots.decor.checksum,
      }
      : null;

    // 6. Sealed replay order and zero artifacts; reading never mutates live decor.
    step(1);
    const replayTick = sim.data().tick;
    const replayTarget = d.objects().find((object) => !object.chainPack);
    d.applyImpact({
      objectId: replayTarget.objectId,
      impulseNs: replayTarget.breakImpulseNs + 1,
      tick: replayTick,
      mode: 'MANUAL',
      instigator: { type: 'VEHICLE', id: 'vehicle:hero:0', driverKind: 'PLAYER' },
    });
    d.worldReset({ tick: replayTick + 1, reason: 'SCENARIO_RESET' });
    const sealed = d.sealReplayChunk();
    const replayBefore = canonical({
      generation: d.generation,
      tick: d.tick,
      objects: d.objects(),
      stats: d.stats(),
    });
    const replayRead = d.readSealedReplayChunk(sealed.chunk);
    const replayAfter = canonical({
      generation: d.generation,
      tick: d.tick,
      objects: d.objects(),
      stats: d.stats(),
    });

    const progressFinal = canonical(sim.missions.progress.snapshot());
    const ledgerFinal = canonical(sim.economy.ledger.snapshot());
    const settingsFinal = canonical(sim.settings.snapshot());
    return {
      startTick,
      layoutOk,
      zones: zones.map((zone) => ({
        zoneId: zone.zoneId, kind: zone.kind, edgePolicy: zone.edgePolicy,
        source: zone.source, introPoints: zone.introPoints.length, routes: zone.routes.length,
      })),
      objects: objects.length,
      packs: packs.length,
      layout,
      moved: {
        ok: moved.ok,
        state: moved.state,
        previousState: moved.previousState,
        movedObjectState: movedObject.state,
        blocking: movedObject.blocking,
        colliderRegistered: movedObject.colliderRegistered,
        reactionDelta: moved.vehicleReaction ? moved.vehicleReaction.deltaVelocityMps : null,
        expectedReaction,
        reactionCapped: moved.vehicleReaction ? moved.vehicleReaction.capped : null,
        feedbackReaction: moved.feedback[0] ? moved.feedback[0].reaction : null,
        feedbackVisual: moved.feedback[0] ? moved.feedback[0].visual.kind : null,
        liveColliders: d.stats().obstacles.livePhysical,
      },
      obstacle: {
        beforeCamera: obstacleBeforeCamera,
        afterCamera: canonical(obstacleAfterCamera.entities),
        containsMoved: obstacleBeforeCamera.includes(target.objectId),
        frameContains: obstacleFrameContains,
        containsAfterBreak: obstacleAfterBreak,
      },
      breakResult: {
        tick: breakTick,
        ok: broken.ok,
        movedStateBeforeBreak,
        state: broken.state,
        emitted: broken.emitted,
        eventId: event ? event.eventId : null,
        eventType: event ? event.type : null,
        instigatorType: event ? event.payload.instigatorType : null,
        instigatorId: event ? event.payload.instigatorId : null,
        creditPlayer: event ? event.payload.creditPlayer : null,
        busEventCount: brokenEvents.length,
        duplicateStatus: duplicateImpact.status,
        duplicateEmitted: duplicateImpact.emitted,
        duplicateEventCount,
        fragments: fragmentsAfterBreak,
        statsPublished: statsPublishedAtBreak,
      },
      aiBroken: {
        ok: aiBroken.ok,
        eventCount: aiBroken.events.length,
        creditPlayer: aiBroken.events[0] ? aiBroken.events[0].payload.creditPlayer : null,
        instigatorType: aiBroken.events[0] ? aiBroken.events[0].payload.instigatorType : null,
        instigatorId: aiBroken.events[0] ? aiBroken.events[0].payload.instigatorId : null,
      },
      structural: {
        codes: structuralResponses.map((response) => response.code),
        allRefused: structuralResponses.every((response) => response.ok === false
          && response.code === 'STRUCTURAL_NOT_DESTRUCTIBLE' && response.layoutIntact === true),
        brokenBefore: brokenBeforeStructural,
        brokenAfter: brokenAfterStructural,
        publishedBefore: publishedBeforeStructural,
        publishedAfter: publishedAfterStructural,
      },
      reset: {
        ok: reset.ok,
        status: reset.status,
        generation: reset.generation,
        previousGeneration: reset.previousGeneration,
        repeatStatus: repeatReset.status,
        repeatGeneration: repeatReset.generation,
        repeatDuplicate: repeatReset.duplicate,
        reopened: reset.objectsReopened,
        fragmentsCleared: reset.fragmentsCleared,
        collidersCleared: reset.collidersCleared,
        brokenAfter: afterResetStats.objects.broken,
        movedAfter: afterResetStats.objects.moved,
        intactAfter: afterResetStats.objects.intact,
        fragmentsAfter: afterResetStats.fragments.active,
        liveCollidersAfter: afterResetStats.obstacles.livePhysical,
        generationBefore: beforeResetStats.generation,
        zeroSideEffects: reset.sideEffects.xpWrites === 0 && reset.sideEffects.scoreWrites === 0
          && reset.sideEffects.ledgerWrites === 0 && reset.sideEffects.profileWrites === 0,
        progressUnchanged: progressAfterReset === progressBefore,
        ledgerUnchanged: ledgerAfterReset === ledgerBefore,
        settingsUnchanged: settingsAfterReset === settingsBefore,
      },
      snapshot: {
        captureOk: initialSnapshotResult.ok,
        bound: initialSnapshot.sessionId === 'session:local'
          && initialSnapshot.sessionKind === 'ACADEMY'
          && initialSnapshot.worldEpoch === 0
          && initialSnapshot.objects.length === 35,
        tamperedCode: tamperedRestore.code,
        foreignCode: foreignRestore.code,
        brokenBeforeTamper,
        brokenAfterTamper,
        generationBeforeRestore,
        restoredOk: restored.ok,
        restoredGeneration: restored.generation,
        brokenAfterRestore,
        fragmentsAfterRestore,
        adapterSlot: adapter.slot,
        adapterValidateOk: adapterValidate.ok === true,
        checkpointSlot: checkpointDecorSlot,
      },
      replay: {
        sealed: sealed.ok && sealed.chunk.sealed === true,
        eventCount: sealed.chunk.events.length,
        types: sealed.chunk.events.map((entry) => entry.type),
        readOk: replayRead.ok,
        reactionTypes: replayRead.reactions.map((entry) => entry.type),
        eventOrder: replayRead.eventOrder,
        chunkOrder: sealed.chunk.events.map((entry) => entry.eventId),
        artifactsZero: replayRead.simulationSteps === 0 && replayRead.physicsSteps === 0
          && replayRead.policySteps === 0 && replayRead.awardSteps === 0
          && replayRead.learningSteps === 0 && replayRead.xpWrites === 0
          && replayRead.scoreWrites === 0 && replayRead.ledgerWrites === 0
          && replayRead.liveMutations === 0,
        liveUnchanged: replayBefore === replayAfter,
      },
      zeroWrites: {
        progressUnchanged: progressFinal === progressBefore,
        ledgerUnchanged: ledgerFinal === ledgerBefore,
        settingsUnchanged: settingsFinal === settingsBefore,
        statsSideEffects: d.stats().sideEffects,
      },
      currentTick: sim.data().tick,
      generation: d.generation,
      frames: sim.data().frames,
      stats: {
        objects: d.stats().objects,
        obstacles: d.stats().obstacles,
        replay: d.stats().replay,
        events: d.stats().events,
      },
    };
  })()`);

  check(scenario && scenario.layoutOk === true, 'layout zones/objects/packs/routes/intro points invalid', failures);
  check(scenario.moved.ok === true && scenario.moved.state === 'MOVED'
    && scenario.moved.movedObjectState === 'MOVED'
    && scenario.moved.blocking === true && scenario.moved.colliderRegistered === true,
  'move impact must reach MOVED with blocking collider', failures);
  check(Math.abs(scenario.moved.reactionDelta - scenario.moved.expectedReaction) < 1e-12,
    'vehicle reaction delta must equal min(impulse, mass*12)/vehicleMass', failures);
  check(scenario.moved.feedbackReaction === 'AWAITING_GESTURE' && scenario.moved.feedbackVisual === 'SHOCK_RING',
    'feedback before audio gesture must be AWAITING_GESTURE + SHOCK_RING', failures);
  check(scenario.obstacle.containsMoved === true && scenario.obstacle.frameContains === true,
    'moved object must appear in queryObstacles and obstacleFrame', failures);
  check(scenario.obstacle.beforeCamera === scenario.obstacle.afterCamera,
    'obstacle query must be independent of camera pose', failures);
  check(scenario.obstacle.containsAfterBreak === false, 'broken object must leave live obstacles', failures);
  check(scenario.breakResult.movedStateBeforeBreak === 'MOVED', 'object must be MOVED before break', failures);
  check(scenario.breakResult.ok === true && scenario.breakResult.state === 'BROKEN'
    && scenario.breakResult.emitted === true, 'break impact must reach BROKEN and emit', failures);
  check(scenario.breakResult.eventType === 'DESTRUCTIBLE_BROKEN'
    && scenario.breakResult.instigatorType === 'VEHICLE'
    && scenario.breakResult.instigatorId === 'vehicle:hero:0'
    && scenario.breakResult.creditPlayer === true,
  'DESTRUCTIBLE_BROKEN must carry real player vehicle instigator/credit', failures);
  check(scenario.breakResult.busEventCount === 1 && scenario.breakResult.duplicateEmitted === false
    && scenario.breakResult.duplicateEventCount === 1,
  'DESTRUCTIBLE_BROKEN must be idempotent once per object/generation', failures);
  check(scenario.breakResult.fragments === 3, 'HIGH quality break must spawn 3 cosmetic fragments', failures);
  check(scenario.aiBroken.ok === true && scenario.aiBroken.eventCount === 1
    && scenario.aiBroken.creditPlayer === false
    && scenario.aiBroken.instigatorType === 'VEHICLE'
    && scenario.aiBroken.instigatorId === 'taxi:probe-ai',
  'AI impact must not fabricate player credit', failures);
  check(scenario.structural.allRefused === true && scenario.structural.brokenAfter === scenario.structural.brokenBefore
    && scenario.structural.publishedBefore === scenario.breakResult.statsPublished + 1
    && scenario.structural.publishedAfter === scenario.structural.publishedBefore,
  'structural objects must refuse break/impact and keep layout intact', failures);
  check(scenario.reset.ok === true && scenario.reset.generation === scenario.reset.generationBefore + 1
    && scenario.reset.repeatStatus === 'IDEMPOTENT' && scenario.reset.repeatDuplicate === true
    && scenario.reset.repeatGeneration === scenario.reset.generation,
  'world reset must increment generation once and be idempotent', failures);
  check(scenario.reset.brokenAfter === 0 && scenario.reset.movedAfter === 0
    && scenario.reset.intactAfter === 35 && scenario.reset.fragmentsAfter === 0
    && scenario.reset.liveCollidersAfter === 0,
  'world reset must clear broken/fragments/colliders and reopen objects', failures);
  check(scenario.reset.zeroSideEffects === true && scenario.reset.progressUnchanged === true
    && scenario.reset.ledgerUnchanged === true && scenario.reset.settingsUnchanged === true,
  'world reset must not write XP/ledger/settings', failures);
  check(scenario.snapshot.captureOk === true && scenario.snapshot.bound === true,
    'decor snapshot must be checksummed and bound to session/kind/worldEpoch', failures);
  check(scenario.snapshot.tamperedCode === 'CHECKSUM_MISMATCH'
    && scenario.snapshot.foreignCode === 'DECOR_SESSION_MISMATCH'
    && scenario.snapshot.brokenBeforeTamper === scenario.snapshot.brokenAfterTamper,
  'tampered/foreign decor snapshots must be refused atomically', failures);
  check(scenario.snapshot.restoredOk === true
    && scenario.snapshot.restoredGeneration === scenario.snapshot.generationBeforeRestore + 1
    && scenario.snapshot.brokenAfterRestore === 0 && scenario.snapshot.fragmentsAfterRestore === 0,
  'decor restore must open a new generation and reopen snapshot state', failures);
  check(scenario.snapshot.adapterSlot === 'decor' && scenario.snapshot.adapterValidateOk === true
    && scenario.snapshot.checkpointSlot && scenario.snapshot.checkpointSlot.sessionId === 'session:local'
    && scenario.snapshot.checkpointSlot.objects === 35,
  'PBI 340 checkpoint decor adapter must capture a bound slot', failures);
  check(scenario.replay.sealed === true && scenario.replay.readOk === true
    && scenario.replay.eventCount >= 2
    && scenario.replay.types.includes('DESTRUCTIBLE_BROKEN')
    && scenario.replay.types.includes('WORLD_RESET')
    && JSON.stringify(scenario.replay.eventOrder) === JSON.stringify(scenario.replay.chunkOrder)
    && scenario.replay.reactionTypes.length === scenario.replay.eventOrder.length,
  'sealed replay must keep DESTRUCTIBLE_BROKEN/WORLD_RESET order', failures);
  check(scenario.replay.artifactsZero === true && scenario.replay.liveUnchanged === true,
    'replay read must produce zero simulation artifacts and no live mutation', failures);
  check(scenario.zeroWrites.progressUnchanged === true && scenario.zeroWrites.ledgerUnchanged === true
    && scenario.zeroWrites.settingsUnchanged === true
    && scenario.zeroWrites.statsSideEffects.xpWrites === 0
    && scenario.zeroWrites.statsSideEffects.scoreWrites === 0
    && scenario.zeroWrites.statsSideEffects.ledgerWrites === 0
    && scenario.zeroWrites.statsSideEffects.profileWrites === 0,
  'destructible impacts/reset/restore must write zero XP/score/ledger/settings', failures);
  check(errors.length === 0, `console errors: ${errors.slice(0, 5).join(' | ')}`, failures);

  // App still renders after destructive interactions.
  await evaluate(`(() => { window.sim.params.paused = false; window.sim.pause(false); return true; })()`).catch(() => null);
  await sleep(450);
  const framesAfter = await evaluate('window.sim && window.sim.data() ? window.sim.data().frames : 0').catch(() => 0);
  check(framesAfter > scenario.frames, 'frames must continue increasing after destructible interactions', failures);
  check(errors.length === 0, `console errors after resume: ${errors.slice(0, 5).join(' | ')}`, failures);

  console.log('✓ destructible layout:', JSON.stringify({
    zones: scenario.zones.map((zone) => ({ kind: zone.kind, policy: zone.edgePolicy })),
    objects: scenario.objects,
    packs: scenario.packs,
    layout: scenario.layout,
  }));
  console.log('✓ impact/event:', JSON.stringify({
    move: scenario.moved.state,
    reaction: scenario.moved.reactionDelta,
    break: scenario.breakResult.state,
    eventId: scenario.breakResult.eventId,
    busEvents: scenario.breakResult.busEventCount,
    aiCredit: scenario.aiBroken.creditPlayer,
  }));
  console.log('✓ obstacle/reset/snapshot/replay:', JSON.stringify({
    obstacleBeforeCamera: scenario.obstacle.containsMoved,
    obstacleAfterBreak: scenario.obstacle.containsAfterBreak,
    resetGeneration: scenario.reset.generation,
    repeat: scenario.reset.repeatStatus,
    restoredGeneration: scenario.snapshot.restoredGeneration,
    replayTypes: scenario.replay.types,
  }));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 5).join(' | '));
  if (failures.length > 0) {
    for (const failure of failures) console.error(`✗ ${failure}`);
    ws.close();
    await cleanup(1);
    return;
  }
  console.log('✓ destructible probe passed with zero console errors');
  ws.close();
  await cleanup(0);
}

main().catch(async (error) => {
  console.error(error);
  process.exit(1);
});
