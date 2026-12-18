#!/usr/bin/env node
/**
 * Headless browser probe for PBI 332: 8-stage campaign catalog + 5-step tutorial.
 *
 * Starts the static server, opens `/?test` in headless Chrome via the DevTools
 * protocol, waits for the real game's first frame/overlay fade and then
 * dynamically imports the served pure modules in the page context
 * (`/src/sim/campaign.js`, `/src/sim/tutorial.js`, `/src/sim/progress.js`,
 * `/src/sim/missions/fleet-challenge-objective.js`) to verify:
 *   - the 8 stable campaign stage IDs, standalone comfort mission and stage 8
 *     fleet-briefing definition compatibility execute in Chromium;
 *   - the tutorial runs the 5 ordered steps on real facts, refuses eligible
 *     LEARNING observations (true/null counted in refusedLearning), treats
 *     PROFILE_ACTIVATE evidence as non-progress and completes on PICKUP+DROPOFF;
 *   - campaign stage 1 cannot be skipped by locked stage 2/HUD/slider/score
 *     fields, progresses only with taxi selection + real MANUAL ride events,
 *     settles its real PBI 329 reward, credits PlayerProgress XP once, unlocks
 *     stage 2, and a completed-stage replay settles NO_REWARD without a second
 *     XP credit;
 *   - the live game keeps advancing frames with no console/shader errors while
 *     and after the modules execute.
 *
 *   node tools/probe-campaign.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-campaign.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_PORT || 5206);
const DEBUG_PORT = Number(process.env.PROBE_DEBUG_PORT || 9339);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-campaign-probe-'));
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
      if (!window.sim || !document.getElementById('loading')) return null;
      const data = window.sim.data();
      if (!(data.frames > 2) || !document.getElementById('loading').hidden) return null;
      return { frames: data.frames, tick: data.tick };
    })()`).catch(() => null);
    if (ready) break;
    await sleep(200);
  }
  if (!ready) {
    for (const error of errors.slice(0, 5)) console.error('console:', error);
    throw new Error('Game did not reach a ready first frame');
  }

  const probe = await evaluate(`(async () => {
    const campaign = await import('/src/sim/campaign.js');
    const tutorial = await import('/src/sim/tutorial.js');
    const progressMod = await import('/src/sim/progress.js');
    const fleet = await import('/src/sim/missions/fleet-challenge-objective.js');
    const failures = [];
    const check = (condition, message) => { if (!condition) failures.push(message); };

    // Catalog + stage 8 fleet briefing compatibility through real browser modules.
    const stage8 = campaign.CAMPAIGN_STAGES[7];
    const briefing = fleet.createFleetChallengeBriefing({
      context: { sessionId: 'probe:session', worldEpoch: 0, learningEpoch: 0 },
      difficulty: 'NORMAL',
      startTick: 0,
      profile: { profileId: 'probe:profile', versionId: 'probe:version:1' },
      definition: stage8.definition,
    });
    check(campaign.CAMPAIGN_STAGE_COUNT === 8 && campaign.CAMPAIGN_MISSION_IDS.length === 8,
      'catalog must expose exactly 8 stable campaign stages');
    check(campaign.CAMPAIGN_MISSION_IDS[0] === 'campaign-1-first-taxi'
      && campaign.CAMPAIGN_MISSION_IDS[7] === 'campaign-8-fleet-challenge',
    'stage IDs must match the documented stable IDs');
    check(campaign.CAMPAIGN_CATALOG.definitions.length === 9
      && campaign.CAMPAIGN_COMFORT_MISSION_ID === 'campaign-5-comfort-ride'
      && campaign.CAMPAIGN_COMFORT_DEFINITION.prerequisites.length === 0,
    'standalone comfort mission must be separate from the 8 stages');
    check(briefing.ok === true && briefing.windowTicks === 43200 && briefing.incidentBudget === 0,
      'stage 8 definition must form the real fleet briefing');

    // Tutorial: 5 ordered steps, eligible LEARNING refused, evidence-only activation.
    const t = tutorial.createTutorial();
    const steps = [];
    const startT = t.start({ tick: 0 });
    check(startT.ok === true && startT.instanceId === tutorial.tutorialInstanceId('tutorial', tutorial.TUTORIAL_ID, 1),
      'tutorial must start attempt 1 with stable identity');
    steps.push(t.currentStep);
    const civilian = t.observeTaxiSelection({ vehicleId: 'taxi:civ', driverKind: 'CIVILIAN', tick: 1 });
    check(civilian.ok === false && civilian.reason === 'NOT_A_TAXI', 'civilian selection must be NOT_A_TAXI');
    const sel = t.observeTaxiSelection({ vehicleId: 'taxi:probe:1', driverKind: 'TAXI', tick: 2 });
    check(sel.ok === true && sel.advanced === true, 'TAXI selection must advance SELECT_TAXI');
    steps.push(t.currentStep);
    const manual = t.observeMode({ vehicleId: 'taxi:probe:1', mode: 'MANUAL', learningEligible: false, tick: 3 });
    check(manual.advanced === true, 'MANUAL projection must advance MODE_MANUAL');
    steps.push(t.currentStep);
    const refusedTrue = t.observeMode({ vehicleId: 'taxi:probe:1', mode: 'LEARNING', learningEligible: true, tick: 4 });
    const refusedNull = t.observeMode({ vehicleId: 'taxi:probe:1', mode: 'LEARNING', learningEligible: null, tick: 5 });
    check(refusedTrue.ok === false && refusedTrue.reason === 'LEARNING_ELIGIBLE_REFUSED'
      && refusedNull.ok === false && refusedNull.reason === 'LEARNING_ELIGIBILITY_NULL_REFUSED'
      && t.readModel().refusedLearning === 2
      && t.currentStep === 'MODE_LEARNING',
    'eligible/null LEARNING observations must be refused for every step and counted');
    const learning = t.observeMode({ vehicleId: 'taxi:probe:1', mode: 'LEARNING', learningEligible: false, tick: 6 });
    check(learning.advanced === true, 'ineligible LEARNING projection must advance MODE_LEARNING');
    steps.push(t.currentStep);
    const auto = t.observeMode({ vehicleId: 'taxi:probe:1', mode: 'AUTO', learningEligible: false, tick: 7 });
    check(auto.advanced === true, 'AUTO projection must advance MODE_AUTO');
    steps.push(t.currentStep);
    const activate = t.observeProfileActivate({ profileVersionId: 'probe:profile:v2', tick: 8 });
    check(activate.evidenceOnly === true && activate.advanced === false && t.currentStep === 'COMPLETE_RIDE',
      'PROFILE_ACTIVATE during tutorial must be evidence only');
    const pickup = t.observeRideEvent({ type: 'PICKUP', rideId: 'ride:probe:1', vehicleId: 'taxi:probe:1', tick: 9 });
    const earlyDrop = t.observeRideEvent({ type: 'DROPOFF', rideId: 'ride:other', vehicleId: 'taxi:probe:1', tick: 10 });
    const drop = t.observeRideEvent({ type: 'DROPOFF', rideId: 'ride:probe:1', vehicleId: 'taxi:probe:1', tick: 11 });
    check(pickup.boarded === true && earlyDrop.ok === false && earlyDrop.reason === 'RIDE_MISMATCH'
      && drop.completed === true && drop.completedBy === 'PLAY'
      && t.readModel().state === 'COMPLETED'
      && t.readModel().steps.every((step) => step.status === 'SATISFIED'),
    'tutorial must complete only on PICKUP then DROPOFF for selected taxi/same ride');
    check(steps.join(',') === 'SELECT_TAXI,MODE_MANUAL,MODE_LEARNING,MODE_AUTO,COMPLETE_RIDE',
      'tutorial must expose the five fixed steps in order');
    const tSnap = t.snapshot();
    const tRestored = tutorial.createTutorial().restore(tSnap);
    check(tRestored.ok === true && tRestored.state === 'COMPLETED', 'tutorial snapshot must restore verified');

    // Campaign stage 1 + tutorial step facts and real P1 reward/XP.
    const progress = progressMod.createPlayerProgress({ playerId: 'probe:player' });
    const c = campaign.createCampaign({ progress });
    const ev = (type, tick, payload, eventId) => ({
      version: 1, eventId, type, tick, sessionId: 'probe:session', worldEpoch: 0, learningEpoch: 0, entities: [], payload,
    });
    const locked = c.start({ missionId: 'campaign-2-first-demonstration' });
    check(locked.ok === false && locked.reason === 'STAGE_LOCKED',
      'stage 2 must be locked before stage 1 settles');
    check(c.start({ missionId: 'campaign-1-first-taxi', forceComplete: true }).reason === 'STYLE_SCORE_INPUT_REJECTED',
      'HUD/slider/caller completion fields must be refused');
    const start1 = c.start({ missionId: 'campaign-1-first-taxi' });
    check(start1.ok === true && start1.instance.attempt === 1, 'stage 1 must start as attempt 1');
    c.advance(10);
    const select1 = c.observeTaxiSelection({ vehicleId: 'taxi:probe:1', driverKind: 'TAXI', tick: 10 });
    check(select1.ok === true, 'campaign stage 1 taxi selection fact must be accepted');
    c.advance(20);
    const man = c.ingestEvent(ev('MANUAL_START', 20, { vehicleId: 'taxi:probe:1', rideId: 'ride:probe:1' }, 'probe:manual'));
    c.advance(30);
    const pick = c.ingestEvent(ev('PICKUP', 30, { vehicleId: 'taxi:probe:1', rideId: 'ride:probe:1' }, 'probe:pickup'));
    c.advance(40);
    const dropCampaign = c.ingestEvent(ev('DROPOFF', 40, { vehicleId: 'taxi:probe:1', rideId: 'ride:probe:1' }, 'probe:drop'));
    check(man.ok === true && pick.ok === true && dropCampaign.ok === true
      && dropCampaign.settlements.length === 1
      && dropCampaign.settlements[0].settlement.status === 'SETTLED',
    'stage 1 must settle through real facts and PBI 329 reward ledger');
    check(c.getStage('campaign-1-first-taxi').state === 'COMPLETED'
      && c.getStage('campaign-2-first-demonstration').unlocked === true,
    'stage 1 completion must unlock stage 2');
    check(progress.readModel().xpBalance === 100 * progressMod.XP_MICRO_PER_XP && c.rewardRows().length === 1,
      'real XP must be credited once for the granted mission reward');

    // Replay completed stage: new attempt identity, NO_REWARD, no second XP.
    const replay = c.replay({ missionId: 'campaign-1-first-taxi' });
    check(replay.ok === true && replay.instance.attempt === 2, 'replay must create attempt 2');
    c.advance(50);
    check(c.observeTaxiSelection({ vehicleId: 'taxi:probe:2', driverKind: 'TAXI', tick: 50 }).ok === true, 'replay taxi selection');
    c.advance(60); c.ingestEvent(ev('MANUAL_START', 60, { vehicleId: 'taxi:probe:2', rideId: 'ride:probe:2' }, 'probe:r-manual'));
    c.advance(70); c.ingestEvent(ev('PICKUP', 70, { vehicleId: 'taxi:probe:2', rideId: 'ride:probe:2' }, 'probe:r-pickup'));
    c.advance(80); const replayDrop = c.ingestEvent(ev('DROPOFF', 80, { vehicleId: 'taxi:probe:2', rideId: 'ride:probe:2' }, 'probe:r-drop'));
    check(replayDrop.settlements.length === 1
      && replayDrop.settlements[0].settlement.status === 'NO_REWARD'
      && replayDrop.settlements[0].settlement.reason === 'REWARD_ALREADY_GRANTED'
      && replayDrop.settlements[0].settlement.xpCredits.length === 0,
    'completed-stage replay must settle NO_REWARD without XP');
    check(progress.readModel().xpBalance === 100 * progressMod.XP_MICRO_PER_XP
      && c.rewardRows().length === 1
      && c.journal().operations.filter((op) => op.op === 'SETTLE').length === 2,
    'replay must not grant a second reward or journal paid settlement');

    // Snapshot/restore round-trip in browser memory and forged rejection.
    const snap = c.snapshot();
    const fresh = campaign.createCampaign({});
    const restored = fresh.restore(snap);
    check(restored.ok === true
      && JSON.stringify(fresh.readModel()) === JSON.stringify(c.readModel())
      && fresh.journal().count === c.journal().count,
    'campaign snapshot must restore state identically in browser');
    const forged = JSON.parse(JSON.stringify(snap));
    forged.missions[0].attempts[0].instanceId = 'mi1:forged';
    const forgedResult = c.restore(forged);
    check(forgedResult.ok === false && forgedResult.restored === false,
      'forged campaign snapshot must be rejected');

    return {
      catalog: {
        stages: campaign.CAMPAIGN_STAGE_COUNT,
        definitions: campaign.CAMPAIGN_CATALOG.definitions.length,
        stage8BriefingOk: briefing.ok === true,
        digest: campaign.CAMPAIGN_CATALOG.digest,
      },
      tutorial: {
        steps,
        refusedLearning: t.readModel().refusedLearning,
        completedBy: t.readModel().completedBy,
        evidenceOnlyActivations: t.readModel().evidenceOnlyProfileActivations.length,
        restored: tRestored.ok === true,
      },
      campaign: {
        stage1State: c.getStage('campaign-1-first-taxi').state,
        stage2Unlocked: c.getStage('campaign-2-first-demonstration').unlocked,
        replayStatus: replayDrop.settlements[0] ? replayDrop.settlements[0].settlement.status : null,
        xpBalanceMicroXp: progress.readModel().xpBalance,
        rewardRows: c.rewardRows().length,
        journalCount: c.journal().count,
        restored: restored.ok === true,
        forgedRejected: forgedResult.ok === false,
      },
      failures,
    };
  })()`);

  const after = await evaluate(`(async () => {
    const beforeFrames = window.sim.data().frames;
    await new Promise((resolveWait) => setTimeout(resolveWait, 400));
    const data = window.sim.data();
    return { beforeFrames, afterFrames: data.frames, tick: data.tick, paused: window.sim.params.paused };
  })()`);

  const failures = [...probe.failures];
  check(Array.isArray(probe.failures) && probe.failures.length === 0, 'module probe reported failures', failures);
  check(probe.campaign.xpBalanceMicroXp === 100000000 || probe.campaign.xpBalanceMicroXp === 100 * 1000000,
    'XP balance must be exactly 100 XP in micro-XP', failures);
  check(after.afterFrames > after.beforeFrames && after.paused === false,
    'live browser game must keep advancing frames after campaign modules execute', failures);

  const result = {
    ready,
    probe,
    liveGameAfter: after,
    failures,
    consoleErrors: errors.slice(0, 5),
  };
  console.log('campaign probe:', JSON.stringify(result, null, 2));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 3).join(' | '));
  if (errors.length) console.error('console errors:', errors.slice(0, 5).join(' | '));

  if (!failures.length && !errors.length) {
    console.log('✓ campaign and tutorial browser probe passed');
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
