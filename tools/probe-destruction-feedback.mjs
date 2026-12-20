#!/usr/bin/env node
/**
 * Headless browser probe for PBI 354: destruction feedback audio, cosmetic
 * fragments/shock rings, HUD copy and sealed replay projection in the real
 * `/?test` composition.
 *
 * Starts the static server, opens `/?test` in an isolated headless Chrome
 * profile and verifies through the real `sim.destructionFeedback` /
 * `sim.destructionReplay` / `sim.destructible` handles:
 *   - before any audio user gesture: AWAITING_GESTURE reaction, SHOCK_RING
 *     world visual, visible accessible HUD text with explicit "visual effect"
 *     copy, 3 HIGH fragments, zero audio commands and no audio context;
 *   - duplicate event/ingest suppression produces no duplicate ring/fragment/
 *     HUD/voice reaction;
 *   - LOW (quality 3) reduces fragments to 1 vs HIGH 3 only while object
 *     states, events and obstacles stay identical;
 *   - real CDP key gesture unlocks the existing single audio host, then real
 *     DESTRUCTIBLE_BROKEN events play procedural material voices within the
 *     4 impact / 14 total voice and 8 audio buffer caps;
 *   - all six documented material playback rates appear and HUD copy never
 *     contains XP-loss/penalty wording;
 *   - sealed replay reproduces only DESTRUCTIBLE_BROKEN/WORLD_RESET in order
 *     with zero simulation/physics/policy/award/learning artifacts, no live
 *     decor/bus mutation, absent events produce no reaction and reset/replay
 *     state works;
 *   - zero console/runtime/shader errors and frames continue rendering.
 *
 *   node tools/probe-destruction-feedback.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_DESTRUCTION_FEEDBACK_PORT || 5240);
const DEBUG_PORT = Number(process.env.PROBE_DESTRUCTION_FEEDBACK_DEBUG_PORT || 9380);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-destruction-feedback-probe-'));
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
        if (!window.sim || !window.sim.destructible || !window.sim.destructionFeedback
          || !window.sim.destructionReplay || !window.sim.destructionHud) return null;
        const data = window.sim.data();
        if (!(data.frames > 2 || (window.sim.params.paused && data.frames >= 1))
          || !document.getElementById('loading').hidden) return null;
        if (!window.sim.checkpoints || !window.sim.decorCheckpointAdapter) return null;
        const hud = document.getElementById('destruction-feedback-hud');
        if (!hud) return null;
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
    throw new Error('Game did not reach a ready first frame with destruction feedback handles');
  }
  const failures = [];

  const initial = await evaluate(`(() => {
    const sim = window.sim;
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
    step(2);
    sim.params.paused = true;
    const feedback = sim.destructionFeedback;
    const controller = feedback.controller;
    const stats = feedback.stats();
    const hud = document.getElementById('destruction-feedback-hud');
    return {
      userGesture: controller.userGesture,
      gestureState: controller.stats().gestureState,
      hudHidden: hud.hidden,
      hudText: hud.textContent,
      hudRole: hud.getAttribute('role'),
      fragmentsActive: stats.feedback.fragments.active,
      ringsActive: stats.feedback.shockRings.active,
      audioUnlocked: stats.audio.unlocked,
      audioPlayed: stats.audio.played,
      tick: sim.data().tick,
      frames: sim.data().frames,
    };
  })()`);
  check(initial.userGesture === false && initial.gestureState === 'AWAITING_GESTURE',
    'before gesture controller must be AWAITING_GESTURE', failures);
  check(initial.hudHidden === true && initial.hudText === '',
    'HUD must be hidden and empty before the first impact', failures);
  check(initial.hudRole === 'status', 'destruction HUD must expose role=status', failures);
  check(initial.fragmentsActive === 0 && initial.ringsActive === 0,
    'no fragments/rings may exist before the first impact', failures);
  check(initial.audioUnlocked === false && initial.audioPlayed === 0,
    'audio must remain locked before a user gesture', failures);

  const preGesture = await evaluate(`(() => {
    const sim = window.sim;
    const d = sim.destructible;
    const feedback = sim.destructionFeedback;
    const controller = feedback.controller;
    const step = (count = 1) => {
      for (let index = 0; index < count; index += 1) {
        sim.params.paused = false;
        sim.advance(1 / 120);
        sim.params.paused = true;
      }
    };
    const canonical = (value) => JSON.stringify(value);
    const forbidden = /-\\s*XP|xp\\s*loss|\\bloss\\b|penalt|negative\\s+XP/i;
    const applyBreak = (skip, impulseFactor = 2) => {
      const targets = d.objects().filter((object) => !object.chainPack && object.state === 'INTACT');
      const target = targets[skip % targets.length];
      step(1);
      const tick = sim.data().tick;
      const response = d.applyImpact({
        objectId: target.objectId,
        impulseNs: target.breakImpulseNs * impulseFactor,
        tick,
        mode: 'MANUAL',
        instigator: { type: 'VEHICLE', id: 'vehicle:hero:0', driverKind: 'PLAYER' },
        vehicleMassKg: 1400,
        direction: { x: 1, z: 0 },
        incidentId: 'probe-fb-' + target.objectId + '-' + tick,
      });
      feedback.updateWorld();
      feedback.updateHud(tick);
      return { target, tick, response, event: response.events[0] || null };
    };

    // 1. High-quality impact before any audio gesture.
    const high = applyBreak(0);
    const highStats = feedback.stats();
    const highHud = document.getElementById('destruction-feedback-hud');
    const highHudText = highHud.textContent;
    const highReaction = controller.reactions().at(-1);
    const highEvent = high.event;
    const highBusEvents = sim.events.recentEvents(500).filter((event) => event.type === 'DESTRUCTIBLE_BROKEN').length;

    // 2. Real duplicate repeat + explicit duplicate ingest must not react twice.
    const duplicateImpact = d.applyImpact({
      objectId: high.target.objectId,
      impulseNs: high.target.breakImpulseNs * 2,
      tick: high.tick,
      mode: 'AUTO',
      instigator: { type: 'VEHICLE', id: 'vehicle:hero:0', driverKind: 'PLAYER' },
      vehicleMassKg: 1400,
      incidentId: 'probe-fb-dup',
    });
    const duplicateIngest = feedback.ingestEvent(highEvent);
    feedback.updateWorld();
    const afterDuplicateStats = feedback.stats();
    const afterDuplicateReactionCount = controller.reactions().length;
    const afterDuplicateHud = document.getElementById('destruction-feedback-hud').textContent;
    const duplicateSnapshot = {
      impactState: duplicateImpact.state,
      impactDuplicate: duplicateImpact.duplicate === true,
      impactEvents: duplicateImpact.events.length,
      ingestDuplicate: duplicateIngest.duplicate === true,
      ingestStatus: duplicateIngest.status,
      reactionsBefore: 1,
      reactionsAfter: afterDuplicateReactionCount,
      ringsAfter: afterDuplicateStats.feedback.shockRings.active,
      fragmentsAfter: afterDuplicateStats.feedback.fragments.active,
      duplicateCount: afterDuplicateStats.feedback.feedback.duplicateEvents,
      audioCommands: afterDuplicateStats.feedback.feedback.audioCommands,
      hudSame: afterDuplicateHud === highHudText,
    };

    // 3. LOW quality (params.quality = 3 -> main loop passes LOW) breaks one
    // object with 1 fragment while HIGH produced 3; state/events/obstacles delta
    // must be identical (one broken object, one event, obstacles unchanged).
    const beforeLowObjects = d.stats().objects;
    const beforeLowObstacles = d.stats().obstacles;
    const beforeLowEvents = d.stats().events.published;
    sim.params.quality = 3;
    step(1);
    const lowQualityRuntime = d.quality;
    const lowQualityFeedback = controller.stats().quality;
    const low = applyBreak(1);
    const lowReaction = controller.reactions().at(-1);
    const afterLowObjects = d.stats().objects;
    const afterLowObstacles = d.stats().obstacles;
    const afterLowEvents = d.stats().events.published;
    sim.params.quality = 0;
    step(1);
    const restoredQuality = { runtime: d.quality, feedback: controller.stats().quality };

    // 4. Check all six documented material rates appear over the broken
    // archetypes; one more object covers each archetype.
    const rateByArchetype = {
      LIGHT_FENCE: 0.82,
      CRATE: 0.70,
      CONE: 1.25,
      BIN: 1.05,
      STREET_FURNITURE: 0.60,
      DECORATIVE_SIGN: 1.45,
    };
    const rateMismatches = [];
    for (const archetype of Object.keys(rateByArchetype)) {
      const already = controller.reactions().some((reaction) => reaction.archetype === archetype);
      if (!already) {
        const target = d.objects().find((object) => !object.chainPack && object.state === 'INTACT'
          && object.archetype === archetype);
        if (target) {
          step(1);
          d.applyImpact({
            objectId: target.objectId,
            impulseNs: target.breakImpulseNs * 2,
            tick: sim.data().tick,
            mode: 'MANUAL',
            instigator: { type: 'VEHICLE', id: 'vehicle:hero:0', driverKind: 'PLAYER' },
            vehicleMassKg: 1400,
            incidentId: 'probe-fb-rate-' + archetype,
          });
          feedback.updateWorld();
          feedback.updateHud(sim.data().tick);
        }
      }
    }
    for (const reaction of controller.reactions()) {
      if (reaction.type !== 'DESTRUCTIBLE_BROKEN') continue;
      const expected = rateByArchetype[reaction.archetype];
      if (expected !== undefined && Math.abs(reaction.playbackRate - expected) > 1e-12) {
        rateMismatches.push({ archetype: reaction.archetype, rate: reaction.playbackRate, expected });
      }
    }
    const seenArchetypes = [...new Set(controller.reactions().filter((reaction) => reaction.type === 'DESTRUCTIBLE_BROKEN')
      .map((reaction) => reaction.archetype))].sort();

    // 5. Pause before gesture; page-level probe then dispatches a real CDP key.
    sim.params.paused = true;
    return {
      high: {
        eventId: highEvent ? highEvent.eventId : null,
        eventType: highEvent ? highEvent.type : null,
        responseState: high.response.state,
        reaction: highReaction.reaction,
        audioState: highReaction.audioState,
        visualKind: highReaction.visual.kind,
        visualEffectText: highReaction.visualEffectText,
        audioPlayed: highReaction.audioPlayed,
        fragmentsSpawned: highReaction.fragmentsSpawned,
        fragmentsActive: highStats.feedback.fragments.active,
        ringsActive: highStats.feedback.shockRings.active,
        worldFragments: highStats.world.pool.fragments,
        worldRings: highStats.world.pool.shockRings,
        worldAllocations: highStats.world.allocations,
        worldPerFrameAllocations: highStats.world.perFrameAllocations,
        hudHidden: highHud.hidden,
        hudText: highHudText,
        hudAudioState: highHud.getAttribute('data-audio-state'),
        hudVisual: highHud.getAttribute('data-visual'),
        hudMaterial: highHud.getAttribute('data-material'),
        hudForbidden: forbidden.test(highHud.textContent),
        hudListeners: highStats.hud.listeners,
        hudRole: highHud.getAttribute('role'),
        hudAriaLive: highHud.getAttribute('aria-live'),
        audioCommands: highStats.feedback.feedback.audioCommands,
        audioLog: controller.audioCommands().length,
        previewPlayed: highStats.audio.played,
        previewUnlocked: highStats.audio.unlocked,
        busEvents: highBusEvents,
        statsSideEffects: highStats.feedback.sideEffects,
      },
      duplicate: duplicateSnapshot,
      lowQuality: {
        runtimeQuality: lowQualityRuntime,
        feedbackQuality: lowQualityFeedback,
        lowReactionFragments: lowReaction.fragmentsSpawned,
        highReactionFragments: highReaction.fragmentsSpawned,
        lowReactionVisualKind: lowReaction.visual.kind,
        lowTextForbidden: forbidden.test(lowReaction.visualEffectText),
        brokenDeltaLow: afterLowObjects.broken - beforeLowObjects.broken,
        intactDeltaLow: afterLowObjects.intact - beforeLowObjects.intact,
        eventsDeltaLow: afterLowEvents - beforeLowEvents,
        obstacleTotalSame: afterLowObstacles.total === beforeLowObstacles.total,
        obstacleLiveSame: afterLowObstacles.livePhysical === beforeLowObstacles.livePhysical,
        restoredQuality,
      },
      rates: {
        seenArchetypes,
        mismatches: rateMismatches,
        allRatesPresent: Object.keys(rateByArchetype).every((archetype) => seenArchetypes.includes(archetype)),
      },
      tickNow: sim.data().tick,
      frames: sim.data().frames,
    };
  })()`);

  check(preGesture.high.eventType === 'DESTRUCTIBLE_BROKEN' && preGesture.high.responseState === 'BROKEN',
    'real PBI 353 break must emit DESTRUCTIBLE_BROKEN and break the object', failures);
  check(preGesture.high.reaction === 'AWAITING_GESTURE' && preGesture.high.audioState === 'AWAITING_GESTURE',
    'reaction before gesture must be AWAITING_GESTURE', failures);
  check(preGesture.high.visualKind === 'SHOCK_RING' && /visual effect/i.test(preGesture.high.visualEffectText),
    'visual before gesture must be SHOCK_RING with explicit visual effect text', failures);
  check(preGesture.high.audioPlayed === false && preGesture.high.audioCommands === 0
    && preGesture.high.previewPlayed === 0 && preGesture.high.previewUnlocked === false,
  `no audio voice/context may be used before a gesture: ${JSON.stringify({
    audioPlayed: preGesture.high.audioPlayed,
    audioCommands: preGesture.high.audioCommands,
    previewPlayed: preGesture.high.previewPlayed,
    previewUnlocked: preGesture.high.previewUnlocked,
  })}`, failures);
  check(preGesture.high.fragmentsSpawned === 3 && preGesture.high.fragmentsActive === 3
    && preGesture.high.ringsActive === 1,
  'HIGH impact must spawn 3 fragments and 1 shock ring', failures);
  check(preGesture.high.worldFragments.active === 3 && preGesture.high.worldFragments.rendered === 3
    && preGesture.high.worldRings.active === 1 && preGesture.high.worldRings.rendered === 1
    && preGesture.high.worldFragments.meshVisible === true && preGesture.high.worldRings.meshVisible === true,
  'world pooled meshes must render the active fragments/shock ring', failures);
  check(preGesture.high.worldAllocations === 0 && preGesture.high.worldPerFrameAllocations === 0,
    'world feedback pools must not allocate per frame', failures);
  check(preGesture.high.hudHidden === false && preGesture.high.hudRole === 'status'
    && preGesture.high.hudAriaLive === 'polite' && /visual effect/i.test(preGesture.high.hudText)
    && /SHOCK_RING/.test(preGesture.high.hudText) && preGesture.high.hudForbidden === false
    && preGesture.high.hudListeners === 0,
  'HUD must visibly show accessible visual effect text without forbidden copy', failures);
  check(preGesture.high.hudAudioState === 'AWAITING_GESTURE' && preGesture.high.hudVisual === 'SHOCK_RING'
    && typeof preGesture.high.hudMaterial === 'string' && preGesture.high.hudMaterial.length > 0,
  'HUD must expose truthful material/visual/audio status attributes', failures);
  check(preGesture.high.busEvents === 1, 'exactly one real DESTRUCTIBLE_BROKEN event must be emitted', failures);
  check(preGesture.high.statsSideEffects.xpWrites === 0 && preGesture.high.statsSideEffects.scoreWrites === 0
    && preGesture.high.statsSideEffects.ledgerWrites === 0 && preGesture.high.statsSideEffects.profileWrites === 0,
  'destruction feedback must write zero XP/score/ledger/profile state', failures);

  check(preGesture.duplicate.impactDuplicate === true && preGesture.duplicate.impactEvents === 0,
    'repeated real impact on BROKEN object must emit no second event', failures);
  check(preGesture.duplicate.ingestDuplicate === true && preGesture.duplicate.ingestStatus === 'DUPLICATE',
    'duplicate event ID ingest must be suppressed', failures);
  check(preGesture.duplicate.reactionsAfter === preGesture.duplicate.reactionsBefore
    && preGesture.duplicate.ringsAfter === 1 && preGesture.duplicate.fragmentsAfter === 3
    && preGesture.duplicate.duplicateCount === 1 && preGesture.duplicate.audioCommands === 0
    && preGesture.duplicate.hudSame === true,
  `duplicate event must not spawn duplicate ring/fragment/HUD/voice reaction: ${JSON.stringify(preGesture.duplicate)}`, failures);

  check(preGesture.lowQuality.runtimeQuality === 'LOW' && preGesture.lowQuality.feedbackQuality === 'LOW'
    && preGesture.lowQuality.restoredQuality.runtime === 'HIGH' && preGesture.lowQuality.restoredQuality.feedback === 'HIGH',
  'app quality preset must propagate HIGH/LOW to destructible and feedback', failures);
  check(preGesture.lowQuality.highReactionFragments === 3 && preGesture.lowQuality.lowReactionFragments === 1,
    'LOW quality must spawn 1 vs HIGH 3 fragments', failures);
  check(preGesture.lowQuality.brokenDeltaLow === 1 && preGesture.lowQuality.intactDeltaLow === -1
    && preGesture.lowQuality.eventsDeltaLow === 1 && preGesture.lowQuality.obstacleTotalSame === true
    && preGesture.lowQuality.obstacleLiveSame === true,
  'LOW quality must not change objects, events or obstacles beyond the single break', failures);
  check(preGesture.lowQuality.lowTextForbidden === false
    && preGesture.lowQuality.lowReactionVisualKind === 'SHOCK_RING',
  'LOW quality break must keep SHOCK_RING visual and clean text', failures);
  check(preGesture.rates.allRatesPresent === true && preGesture.rates.mismatches.length === 0,
    `all six material playback rates must match: ${JSON.stringify(preGesture.rates)}`, failures);

  // Real CDP key gesture unlocks the existing audio host exactly like player input.
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    code: 'KeyZ',
    key: 'z',
    windowsVirtualKeyCode: 90,
    nativeVirtualKeyCode: 90,
  });
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    code: 'KeyZ',
    key: 'z',
    windowsVirtualKeyCode: 90,
    nativeVirtualKeyCode: 90,
  });
  await sleep(200);

  const unlocked = await evaluate(`(() => {
    const sim = window.sim;
    const feedback = sim.destructionFeedback;
    const controller = feedback.controller;
    return {
      userGesture: controller.userGesture,
      gestureState: controller.stats().gestureState,
      audio: feedback.audio(),
    };
  })()`);
  check(unlocked.userGesture === true && unlocked.gestureState === 'UNLOCKED',
    'real user gesture must unlock feedback audio state', failures);
  check(unlocked.audio.unlocked === true
    && (unlocked.audio.contextState === 'running' || unlocked.audio.contextState === 'suspended'),
  `existing sound host must own one AudioContext after gesture: ${JSON.stringify(unlocked.audio)}`, failures);
  check(unlocked.audio.impactBuffers > 0 && unlocked.audio.impactBuffers <= 8
    && unlocked.audio.impactBufferCapacity === 8,
  'procedural material buffers must be created within the 8-buffer cap', failures);

  const postGesture = await evaluate(`(() => {
    const sim = window.sim;
    const d = sim.destructible;
    const feedback = sim.destructionFeedback;
    const controller = feedback.controller;
    const step = (count = 1) => {
      for (let index = 0; index < count; index += 1) {
        sim.params.paused = false;
        sim.advance(1 / 120);
        sim.params.paused = true;
      }
    };
    const forbidden = /-\\s*XP|xp\\s*loss|\\bloss\\b|penalt|negative\\s+XP/i;
    const beforeAudio = feedback.audio();
    const commandsBefore = controller.stats().feedback.audioCommands;
    const reactions = [];
    for (let index = 0; index < 5; index += 1) {
      const targets = d.objects().filter((object) => !object.chainPack && object.state === 'INTACT');
      const target = targets[index % targets.length];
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
        incidentId: 'probe-fb-audio-' + index + '-' + tick,
      });
      feedback.updateWorld();
      feedback.updateHud(tick);
      const reaction = controller.reactions().at(-1);
      reactions.push({
        state: response.state,
        eventId: response.events[0] ? response.events[0].eventId : null,
        reaction: reaction.reaction,
        audioState: reaction.audioState,
        audioPlayed: reaction.audioPlayed,
        voiceId: reaction.voiceId,
        voiceReason: reaction.voiceReason,
        material: reaction.material,
        playbackRate: reaction.playbackRate,
        intensity: reaction.intensity,
        light: reaction.light,
        visualKind: reaction.visual.kind,
      });
    }
    const afterAudio = feedback.audio();
    const controllerStats = controller.stats();
    const wrapperStats = feedback.stats();
    const hud = document.getElementById('destruction-feedback-hud');
    const audioCommands = controller.audioCommands();
    sim.params.paused = true;
    return {
      reactions,
      commandsBefore,
      commandsAfter: controllerStats.feedback.audioCommands,
      audioCommands,
      beforeAudio,
      afterAudio,
      voices: controllerStats.voices,
      stats: {
        feedback: controllerStats.feedback,
        voices: controllerStats.voices,
        audioBuffers: controllerStats.audioBuffers,
      },
      hud: {
        hidden: hud.hidden,
        text: hud.textContent,
        audioState: hud.getAttribute('data-audio-state'),
        visual: hud.getAttribute('data-visual'),
        forbidden: forbidden.test(hud.textContent),
      },
      world: {
        fragments: wrapperStats.world.pool.fragments,
        rings: wrapperStats.world.pool.shockRings,
        allocations: wrapperStats.world.allocations,
      },
      tick: sim.data().tick,
    };
  })()`);

  const playbackStates = postGesture.reactions.slice(0, 4).map((reaction) => reaction.reaction);
  check(playbackStates.every((state) => state === 'PLAYBACK')
    && postGesture.reactions.slice(0, 4).every((reaction) => reaction.audioPlayed === true
      && typeof reaction.voiceId === 'string'),
  `first 4 unlocked impacts must allocate impact voices: ${JSON.stringify(postGesture.reactions)}`, failures);
  check(postGesture.reactions[4].reaction === 'VOICE_LIMIT'
    && postGesture.reactions[4].audioPlayed === false
    && postGesture.reactions[4].voiceReason === 'IMPACT_VOICE_LIMIT'
    && postGesture.reactions[4].visualKind === 'SHOCK_RING',
  '5th unlocked impact must hit the 4 impact voice cap while keeping visuals', failures);
  check(postGesture.commandsAfter - postGesture.commandsBefore === 4
    && postGesture.audioCommands.length >= 4,
  'audio commands must be bounded to 4 new impact voices after unlock', failures);
  check(postGesture.afterAudio.played - postGesture.beforeAudio.played === 4,
    `procedural sound must play exactly 4 new voices: ${postGesture.beforeAudio.played} -> ${postGesture.afterAudio.played}`, failures);
  check(postGesture.afterAudio.impactVoices <= 4 && postGesture.afterAudio.impactVoiceCapacity === 4
    && postGesture.stats.voices.impactActive <= 4 && postGesture.stats.voices.impactCapacity === 4
    && postGesture.stats.voices.totalCapacity === 14,
  'impact/total voice caps must be 4/14 in both feedback and sound stats', failures);
  check(postGesture.afterAudio.impactBuffers <= 8 && postGesture.stats.audioBuffers.count <= 8
    && postGesture.stats.audioBuffers.capacity === 8,
  'audio buffer cap 8 must hold in sound and feedback stats', failures);
  check(postGesture.afterAudio.errors === 0,
    `procedural impact playback must not error: ${JSON.stringify(postGesture.afterAudio)}`, failures);
  check(postGesture.audioCommands.some((command) => command.playbackRate !== undefined)
    && postGesture.audioCommands.every((command) => typeof command.material === 'string'
      && Number.isFinite(command.playbackRate) && command.intensity > 0 && command.intensity <= 1
      && typeof command.light === 'boolean'),
  'audio commands must carry material, documented playback rate, intensity and light flag', failures);
  check(postGesture.stats.audioBuffers.ids.length <= 8, 'feedback audio buffer ids must stay bounded', failures);
  check(postGesture.hud.hidden === false && postGesture.hud.forbidden === false
    && /visual effect/i.test(postGesture.hud.text) && postGesture.hud.visual === 'SHOCK_RING'
    && (postGesture.hud.audioState === 'VOICE_LIMIT' || postGesture.hud.audioState === 'PLAYBACK'),
  'HUD after unlock must keep visual effect text with no forbidden copy', failures);

  const replay = await evaluate(`(() => {
    const sim = window.sim;
    const d = sim.destructible;
    const feedback = sim.destructionFeedback;
    const controller = feedback.controller;
    const step = (count = 1) => {
      for (let index = 0; index < count; index += 1) {
        sim.params.paused = false;
        sim.advance(1 / 120);
        sim.params.paused = true;
      }
    };
    const canonical = (value) => JSON.stringify(value);
    const tick = sim.data().tick;
    const reset = sim.decorReset.worldReset({
      tick,
      reason: 'SCENARIO_RESET',
      resetId: 'probe-feedback-replay-reset',
    });
    step(1);
    const sealed = d.sealReplayChunk();
    const chunk = sealed.chunk;
    const liveBefore = canonical({
      generation: d.generation,
      tick: d.tick,
      objects: d.objects(),
      fragments: d.fragments(),
      obstacles: d.stats().obstacles,
      events: d.stats().events,
      feedbackGeneration: d.generation,
    });
    const busBefore = sim.events.stats();
    const feedbackBefore = controller.stats();
    const projection = sim.destructionReplay.projectSealedChunk(chunk);
    const liveAfter = canonical({
      generation: d.generation,
      tick: d.tick,
      objects: d.objects(),
      fragments: d.fragments(),
      obstacles: d.stats().obstacles,
      events: d.stats().events,
      feedbackGeneration: d.generation,
    });
    const busAfter = sim.events.stats();
    const feedbackAfter = controller.stats();
    const chunkEventIds = chunk.events.map((event) => event.eventId);
    const chunkTypes = chunk.events.map((event) => event.type);
    const allowed = ['DESTRUCTIBLE_BROKEN', 'WORLD_RESET'];
    const artifacts = projection.artifacts || {};
    const artifactsZero = [
      'simulationSteps', 'physicsSteps', 'policySteps', 'awardSteps', 'learningSteps',
      'xpWrites', 'scoreWrites', 'ledgerWrites', 'profileWrites', 'liveMutations',
      'busEmissions', 'liveBusEmissions', 'audioPlayed', 'rendererCalls',
    ].every((key) => artifacts[key] === 0);
    const absentReaction = sim.destructionReplay.getReaction('destructible-broken:1:decor:absent');
    const resetReaction = sim.destructionReplay.getResetReaction();
    const replayReset = sim.destructionReplay.reset();
    const afterResetModel = sim.destructionReplay.readModel();
    const replayAgain = sim.destructionReplay.projectSealedChunk(chunk);
    const liveSealed = sim.destructionReplay.projectLiveSealedChunk();
    sim.params.paused = true;
    return {
      resetOk: reset.ok === true,
      sealedOk: sealed.ok === true && chunk.sealed === true,
      chunkEventIds,
      chunkTypes,
      projectionOk: projection.ok === true,
      eventOrder: projection.eventOrder,
      reactionOrder: projection.reactionOrder,
      reactionTypes: projection.reactions.map((reaction) => reaction.type),
      onlyAllowedTypes: chunkTypes.every((type) => allowed.includes(type))
        && projection.reactions.every((reaction) => allowed.includes(reaction.type)),
      orderMatches: canonical(projection.eventOrder) === canonical(chunkEventIds)
        && canonical(projection.reactionOrder) === canonical(chunkEventIds)
        && canonical(projection.reactions.map((reaction) => reaction.eventId)) === canonical(chunkEventIds),
      hasBrokenAndReset: chunkTypes.includes('DESTRUCTIBLE_BROKEN') && chunkTypes.includes('WORLD_RESET'),
      artifactsZero,
      liveUnchanged: liveBefore === liveAfter,
      busUnchanged: busBefore.accepted === busAfter.accepted && busBefore.delivered === busAfter.delivered,
      feedbackUnchanged: feedbackBefore.feedback.eventsIngested === feedbackAfter.feedback.eventsIngested
        && feedbackBefore.feedback.duplicateEvents === feedbackAfter.feedback.duplicateEvents,
      absentReaction,
      resetReactionType: resetReaction ? resetReaction.type : null,
      replayResetOk: replayReset.ok === true && afterResetModel.loaded === false,
      replayAgainOk: replayAgain.ok === true
        && canonical(replayAgain.reactionOrder) === canonical(projection.reactionOrder),
      liveSealedOk: liveSealed.ok === true && liveSealed.reactions.length >= 1,
      finalActive: projection.active,
      replayStats: sim.destructionReplay.stats(),
      duplicateSuppressedInFeedback: controller.stats().feedback.duplicateEvents >= 1,
    };
  })()`);

  check(replay.resetOk === true && replay.sealedOk === true
    && replay.hasBrokenAndReset === true && replay.projectionOk === true,
  'real sealed replay chunk with DESTRUCTIBLE_BROKEN/WORLD_RESET must project', failures);
  check(replay.onlyAllowedTypes === true && replay.orderMatches === true
    && replay.reactionTypes.every((type) => type === 'DESTRUCTIBLE_BROKEN' || type === 'WORLD_RESET'),
  'replay must reproduce only DESTRUCTIBLE_BROKEN/WORLD_RESET in original order', failures);
  check(replay.artifactsZero === true, 'replay projection must report zero simulation/physics/policy/award/learning artifacts', failures);
  check(replay.liveUnchanged === true && replay.busUnchanged === true && replay.feedbackUnchanged === true,
    'replay must not mutate live decor, live bus or live feedback state', failures);
  check(replay.absentReaction === null, 'absent replay event must produce no reaction', failures);
  check(replay.resetReactionType === 'WORLD_RESET' && replay.finalActive.rings === 0
    && replay.finalActive.fragments === 0 && replay.finalActive.hudVisible === false,
  'replay WORLD_RESET must clear replay presentation state', failures);
  check(replay.replayResetOk === true && replay.replayAgainOk === true && replay.liveSealedOk === true,
    'replay reset/replay state must reload sealed chunks cleanly', failures);
  check(replay.replayStats.liveMutations === 0 && replay.replayStats.busEmissions === 0
    && replay.replayStats.audioPlayed === 0,
  'replay stats must report zero live mutation/bus/audio effects', failures);
  check(errors.length === 0, `console errors: ${errors.slice(0, 5).join(' | ')}`, failures);

  await evaluate(`(() => { window.sim.params.paused = false; window.sim.pause(false); return true; })()`).catch(() => null);
  await sleep(450);
  const framesAfter = await evaluate('window.sim && window.sim.data() ? window.sim.data().frames : 0').catch(() => 0);
  check(framesAfter > preGesture.frames, 'frames must continue increasing after destruction feedback interactions', failures);
  check(errors.length === 0, `console errors after resume: ${errors.slice(0, 5).join(' | ')}`, failures);

  console.log('✓ pre-gesture feedback:', JSON.stringify({
    reaction: preGesture.high.reaction,
    visual: preGesture.high.visualKind,
    fragments: preGesture.high.fragmentsActive,
    rings: preGesture.high.ringsActive,
    hud: preGesture.high.hudText,
    worldPool: { fragments: preGesture.high.worldFragments.rendered, rings: preGesture.high.worldRings.rendered },
  }));
  console.log('✓ quality/duplicate:', JSON.stringify({
    highFragments: preGesture.lowQuality.highReactionFragments,
    lowFragments: preGesture.lowQuality.lowReactionFragments,
    duplicateStatus: preGesture.duplicate.ingestStatus,
    rates: preGesture.rates.seenArchetypes,
  }));
  console.log('✓ audio unlock/voices:', JSON.stringify({
    gesture: unlocked.userGesture,
    context: unlocked.audio.contextState,
    played: postGesture.afterAudio.played - postGesture.beforeAudio.played,
    impactVoices: postGesture.stats.voices.impactActive,
    buffers: postGesture.afterAudio.impactBuffers,
    states: postGesture.reactions.map((reaction) => reaction.reaction),
  }));
  console.log('✓ replay:', JSON.stringify({
    chunkTypes: replay.chunkTypes,
    reactionTypes: replay.reactionTypes,
    liveUnchanged: replay.liveUnchanged,
    absent: replay.absentReaction,
  }));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 5).join(' | '));
  if (failures.length > 0) {
    for (const failure of failures) console.error(`✗ ${failure}`);
    ws.close();
    await cleanup(1);
    return;
  }
  console.log('✓ destruction feedback probe passed with zero console errors');
  ws.close();
  await cleanup(0);
}

main().catch(async (error) => {
  console.error(error);
  process.exit(1);
});
