#!/usr/bin/env node
/**
 * Headless browser probe for PBI 342: complete `.sdasave` export, preview and
 * atomic import in the real `/?test` composition over IndexedDB.
 *
 * Starts the static server, opens `/?test` in an isolated headless Chrome
 * profile (fresh temporary user-data-dir = isolated DB/profile), and verifies:
 *   - fresh boot reaches a first frame with checkpoint storage READY/WRITER;
 *   - real state is seeded (ticks advanced deterministically while the frame
 *     loop is paused, XP credited, settings remapped, a real tariff quote /
 *     terminal ledger settlement recorded, hero pose known);
 *   - export is a four-step read-only job (`claimsBrowserWrite: false`, no DB
 *     writes), produces a valid canonical savefile whose summary matches live
 *     state and preserves the same generation/tick;
 *   - rejected/tampered files and missing/stale preview confirmations cause
 *     zero writes (DB digest byte-identical) and preview writes nothing;
 *   - confirmed import via preview replaces (not adds) live progression,
 *     settings, economy, hero pose and durable rows; launches PAUSED/AUTO with
 *     input released, zero MANUAL vehicles, no rewards reapplied and no offline
 *     credit; deleted mutated extra XP/settlement are gone;
 *   - a second identical import reports `xpDelta: 0`, unchanged daily reward
 *     count and the same economic revision;
 *   - zero console/runtime errors.
 *
 *   node tools/probe-savefile.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-savefile.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_SAVEFILE_PORT || 5230);
const DEBUG_PORT = Number(process.env.PROBE_SAVEFILE_DEBUG_PORT || 9369);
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

  const profile = await mkdtemp(join(tmpdir(), 'eden-savefile-probe-'));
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
        if (!window.sim || !window.sim.savefile || !window.sim.checkpoints || !window.sim.persistence) return null;
        const data = window.sim.data();
        if (!(data.frames > 2 || (window.sim.params.paused && data.frames >= 1))
          || !document.getElementById('loading').hidden) return null;
        const status = window.sim.checkpoints.status();
        if (!status.boot || status.boot.done !== true) return { waiting: 'boot' };
        if (status.storage.state !== 'READY') return { waiting: status.storage.state || 'storage' };
        return {
          frames: data.frames,
          tick: data.tick,
          paused: window.sim.params.paused,
          storage: status.storage,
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
    throw new Error('Game did not reach a ready first frame with savefile handles');
  }
  const failures = [];

  // Seed real state while the render frame loop is paused so ticks are deterministic.
  const seeded = await evaluate(`(async () => {
    const sim = window.sim;
    sim.params.paused = true;
    sim.pause(true);
    sim.keys.clear();
    const stable = (value) => JSON.parse(JSON.stringify(value));
    let tick = sim.data().tick;
    // Advance deterministically to a nonzero boundary without reaching 1800.
    const targetTick = Math.max(tick + 60, 240);
    let guard = 0;
    while (sim.data().tick < targetTick && guard < 2000) {
      sim.params.paused = false;
      sim.advance(1 / 120);
      sim.params.paused = true;
      guard += 1;
    }
    sim.params.paused = true;
    tick = sim.data().tick;
    const progress = sim.missions.progress;
    const credit1 = progress.creditDaily({
      instanceId: 'probe-save-daily-1',
      kind: 'XP',
      status: 'GRANTED',
      amountMicroXp: 100000000,
      tick,
    });
    const settingsBefore = sim.settings.snapshot();
    const remap = settingsBefore.controlPreferences.bindings.TAKE_MANUAL === 'F6'
      ? { ok: true, changed: false }
      : await sim.settings.remap('TAKE_MANUAL', 'F6');
    const quote = sim.economy.tariff.quote({
      rideId: 'probe-save-ride-1',
      requestId: 'probe-save-request-1',
      taxiId: 'taxi:1',
      vehicleKind: 'TAXI',
      plannedDistanceM: 2500,
      referenceDurationSeconds: 120,
      tick,
    });
    let settled = null;
    let kpiReceipt = null;
    if (quote && quote.status === 'QUOTED') {
      settled = sim.economy.ledger.settle({
        rideId: 'probe-save-ride-1',
        state: 'COMPLETED',
        reason: null,
        tick,
        passengerAboard: true,
      });
      if (settled && settled.status === 'SETTLED') {
        const revenue = settled.totals && Number.isSafeInteger(settled.totals.driverNetMinorUnits)
          ? settled.totals.driverNetMinorUnits
          : 100000;
        kpiReceipt = sim.economy.kpi.applySettlement({
          rideId: 'probe-save-ride-1',
          state: 'COMPLETED',
          tick,
          revenueMinorUnits: revenue,
        });
      }
    }
    const hero = { x: sim.state.x, z: sim.state.z, yaw: sim.state.yaw };
    const modes = sim.modes.listVehicles().map((entry) => entry.mode);
    const openSegments = sim.modes.openSegments().length;
    const state = sim.savefile.currentState();
    return {
      tick,
      guard,
      credit: { ok: credit1.ok, credited: credit1.credited, xpBalance: progress.snapshot().xpBalance },
      remap: { ok: remap.ok, changed: remap.changed, version: sim.settings.snapshot().version },
      quote: quote ? { status: quote.status } : null,
      settled: settled ? { status: settled.status } : null,
      kpiReceipt: kpiReceipt ? { ok: kpiReceipt.ok !== false } : null,
      hero: stable(hero),
      modes,
      openSegments,
      progress: {
        xpBalance: progress.snapshot().xpBalance,
        level: progress.snapshot().level,
        entryIds: progress.snapshot().entries.map((entry) => entry.entryId),
      },
      daily: {
        dailyDate: sim.missions.daily.snapshot().set?.dailyDate ?? null,
        rewardCount: (sim.missions.daily.snapshot().rewardRegistry || []).length,
      },
      economyTick: sim.economy.clock.tick,
      settlementCount: sim.economy.ledger.snapshot().settlements.length,
      settingsBinding: sim.settings.controlPreferences.bindings.TAKE_MANUAL,
      settingsVersion: sim.settings.snapshot().version,
      state,
      storage: sim.checkpoints.status().storage,
    };
  })()`);
  check(seeded.storage.state === 'READY' && seeded.storage.role === 'WRITER', 'storage must be READY/WRITER', failures);
  check(seeded.credit.ok === true && seeded.progress.xpBalance === 100000000, 'seeded XP credit must apply', failures);
  check(seeded.remap.ok === true && seeded.settingsBinding === 'F6', 'seeded settings remap must apply', failures);
  check(seeded.quote && seeded.quote.status === 'QUOTED' && seeded.settled && seeded.settled.status === 'SETTLED',
    'seeded tariff quote and settlement must apply', failures);
  check(seeded.economyTick > 0, 'seeded economy clock tick must be nonzero', failures);
  check(seeded.modes.every((mode) => mode === 'AUTO') && seeded.openSegments === 0,
    'seeded world stays AUTO with no open segment for the hot apply test', failures);

  // Export a coherent read-only savefile.
  const exported = await evaluate(`(async () => {
    const sim = window.sim;
    const dbDigest = async () => {
      const stores = ['meta', 'profiles', 'profileActivations', 'segments', 'scenarios', 'progress', 'settings', 'checkpoints'];
      const out = {};
      for (const store of stores) {
        try { out[store] = await sim.persistence.getAll(store); } catch { out[store] = []; }
      }
      return sim.savefile.savefileDigest(out);
    };
    const before = await dbDigest();
    const events = [];
    const result = await sim.savefile.exportSavefile({ onProgress: (event) => events.push(event) });
    const after = await dbDigest();
    if (!result.ok) return { error: result, before, after };
    const read = sim.savefile.readSavefile(result.text);
    const preview = sim.savefile.preview(result.text);
    return {
      ok: true,
      before,
      after,
      dbUnchanged: before === after,
      events,
      claimsBrowserWrite: result.claimsBrowserWrite,
      writes: result.writes,
      fileReadyForDownload: result.fileReadyForDownload,
      status: result.status,
      summary: result.summary,
      launch: result.launch,
      sizes: result.sizes,
      checksum: result.checksum,
      filename: result.filename,
      textLength: result.text.length,
      textBytes: new TextEncoder().encode(result.text).length,
      read: { ok: read.ok, code: read.code || null, summary: read.ok ? read.summary : null },
      preview: { ok: preview.ok, code: preview.code || null, summary: preview.ok ? preview.summary : null },
      text: result.text,
    };
  })()`);
  if (exported.error) throw new Error(`export failed: ${JSON.stringify(exported.error)}`);
  check(exported.dbUnchanged === true, 'export must not write durable rows', failures);
  check(exported.claimsBrowserWrite === false && exported.writes === 0, 'export must claim no browser write', failures);
  check(exported.fileReadyForDownload === true && exported.status === 'FILE_READY', 'export must report file ready', failures);
  check(JSON.stringify(exported.events.map((entry) => entry.step)) === JSON.stringify(['CAPTURE', 'ASSEMBLE', 'CHECKSUM', 'READY']),
    'export must report four ordered job steps', failures);
  check(JSON.stringify(exported.events.map((entry) => entry.fraction)) === JSON.stringify([0.25, 0.5, 0.75, 1]),
    'export fraction must be 0..1 across four phases', failures);
  check(exported.read.ok === true && exported.read.summary.sessions.length === 1, 'exported text must validate on read', failures);
  check(exported.preview.ok === true, 'exported text must validate in preview', failures);
  check(exported.summary.tick === seeded.tick, 'exported generation tick must equal seeded tick', failures);
  check(exported.summary.xp.totalBalanceMicroXp === 100000000, 'export summary must report real XP total', failures);
  check(exported.summary.daily.bySession.ACADEMY.rewardCount === seeded.daily.rewardCount,
    'export summary must report daily reward count', failures);
  check(exported.summary.profile.ACADEMY.profileId === 'profile-academy-local',
    'export summary must report live profile', failures);
  check(exported.sizes.totalBytes === exported.textBytes && exported.sizes.capBytes === 12285272,
    'export sizes must balance canonical UTF-8 bytes and published cap', failures);
  check(typeof exported.filename === 'string' && exported.filename.endsWith('.sdasave'),
    'export must name a .sdasave file', failures);

  // Mutate the live world/economy/settings/XP without advancing the fixed tick.
  const mutated = await evaluate(`(async () => {
    const sim = window.sim;
    const stable = (value) => JSON.parse(JSON.stringify(value));
    const tick = sim.data().tick;
    const extra = sim.missions.progress.creditDaily({
      instanceId: 'probe-save-daily-2',
      kind: 'XP',
      status: 'GRANTED',
      amountMicroXp: 50000000,
      tick,
    });
    const remap = await sim.settings.remap('TAKE_MANUAL', 'F7');
    const quote = sim.economy.tariff.quote({
      rideId: 'probe-save-ride-2',
      requestId: 'probe-save-request-2',
      taxiId: 'taxi:2',
      vehicleKind: 'TAXI',
      plannedDistanceM: 1800,
      referenceDurationSeconds: 90,
      tick,
    });
    let settled = null;
    if (quote && quote.status === 'QUOTED') {
      settled = sim.economy.ledger.settle({
        rideId: 'probe-save-ride-2',
        state: 'COMPLETED',
        reason: null,
        tick,
        passengerAboard: true,
      });
    }
    sim.resetAt({ x: 45, z: -90, yaw: 1.1 });
    return {
      tick,
      extra: { ok: extra.ok, credited: extra.credited },
      remap: { ok: remap.ok, changed: remap.changed },
      quote: quote ? { status: quote.status } : null,
      settled: settled ? { status: settled.status } : null,
      xpBalance: sim.missions.progress.snapshot().xpBalance,
      entryIds: sim.missions.progress.snapshot().entries.map((entry) => entry.entryId),
      settlementCount: sim.economy.ledger.snapshot().settlements.length,
      settingsBinding: sim.settings.controlPreferences.bindings.TAKE_MANUAL,
      settingsVersion: sim.settings.snapshot().version,
      hero: stable({ x: sim.state.x, z: sim.state.z, yaw: sim.state.yaw }),
      currentState: sim.savefile.currentState(),
    };
  })()`);
  check(mutated.extra.ok === true && mutated.xpBalance === 150000000, 'mutation must add temporary XP', failures);
  check(mutated.remap.ok === true && mutated.settingsBinding === 'F7', 'mutation must change settings to F7', failures);
  check(mutated.settled && mutated.settled.status === 'SETTLED' && mutated.settlementCount === 2,
    'mutation must add a temporary settlement', failures);
  check(mutated.tick === seeded.tick, 'mutation must keep the fixed tick aligned', failures);

  // Rejections and preview checks must write nothing and leave the DB byte-identical.
  const rejectionChecks = await evaluate(`(async () => {
    const sim = window.sim;
    const dbDigest = async () => {
      const stores = ['meta', 'profiles', 'profileActivations', 'segments', 'scenarios', 'progress', 'settings', 'checkpoints'];
      const out = {};
      for (const store of stores) {
        try { out[store] = await sim.persistence.getAll(store); } catch { out[store] = []; }
      }
      return sim.savefile.savefileDigest(out);
    };
    const text = ${JSON.stringify(exported.text)};
    const baseline = await dbDigest();
    const tamperedObj = JSON.parse(text);
    tamperedObj.checksum.value = (tamperedObj.checksum.value[0] === '0' ? '1' : '0') + tamperedObj.checksum.value.slice(1);
    const tamperedText = JSON.stringify(tamperedObj);
    const tamperedPreview = sim.savefile.preview(tamperedText);
    const tamperedImport = await sim.savefile.importSavefile(tamperedText, {
      previewId: '0'.repeat(64),
      confirmed: true,
    });
    const afterTamper = await dbDigest();

    const stalePreview = sim.savefile.preview(text);
    const extraCredit = sim.missions.progress.creditDaily({
      instanceId: 'probe-save-daily-3',
      kind: 'XP',
      status: 'GRANTED',
      amountMicroXp: 1000000,
      tick: sim.data().tick,
    });
    const staleImport = await sim.savefile.importSavefile(text, {
      previewId: stalePreview.previewId,
      confirmed: true,
    });
    const afterStale = await dbDigest();
    return {
      baseline,
      tamperedPreview: { ok: tamperedPreview.ok, code: tamperedPreview.code || null },
      tamperedImport: { ok: tamperedImport.ok, code: tamperedImport.code || null, writes: tamperedImport.writes },
      tamperUnchanged: baseline === afterTamper,
      stalePreviewOk: stalePreview.ok === true,
      extraCredit: { ok: extraCredit.ok, credited: extraCredit.credited },
      staleImport: { ok: staleImport.ok, code: staleImport.code || null, reason: staleImport.reason || null },
      staleUnchanged: afterTamper === afterStale,
      xpAfterStale: sim.missions.progress.snapshot().xpBalance,
    };
  })()`);
  check(rejectionChecks.tamperedPreview.ok === false && rejectionChecks.tamperedPreview.code === 'CHECKSUM_MISMATCH',
    'tampered file must be refused with CHECKSUM_MISMATCH on preview', failures);
  check(rejectionChecks.tamperedImport.ok === false && rejectionChecks.tamperedImport.code === 'CHECKSUM_MISMATCH',
    'tampered file import must be refused with CHECKSUM_MISMATCH', failures);
  check(rejectionChecks.tamperedImport.writes === 0 && rejectionChecks.tamperUnchanged === true,
    'tampered file must cause zero writes', failures);
  check(rejectionChecks.stalePreviewOk === true, 'preview of exported file must succeed after mutation', failures);
  check(rejectionChecks.extraCredit.credited === true && rejectionChecks.xpAfterStale === 151000000,
    'stale preview probe must mutate live XP', failures);
  check(rejectionChecks.staleImport.ok === false && rejectionChecks.staleImport.code === 'PREVIEW_STALE',
    'import must refuse a stale preview with PREVIEW_STALE', failures);
  check(rejectionChecks.staleUnchanged === true, 'stale preview refusal must leave DB byte-identical', failures);

  // Preview, confirmation gating and atomic import.
  const imported = await evaluate(`(async () => {
    const sim = window.sim;
    const dbDigest = async () => {
      const stores = ['meta', 'profiles', 'profileActivations', 'segments', 'scenarios', 'progress', 'settings', 'checkpoints'];
      const out = {};
      for (const store of stores) {
        try { out[store] = await sim.persistence.getAll(store); } catch { out[store] = []; }
      }
      return sim.savefile.savefileDigest(out);
    };
    const text = ${JSON.stringify(exported.text)};
    const beforePreview = await dbDigest();
    const current = sim.savefile.currentState();
    const preview = sim.savefile.preview(text);
    const afterPreview = await dbDigest();
    const noPreview = await sim.savefile.importSavefile(text, { confirmed: true });
    const noConfirm = await sim.savefile.importSavefile(text, { previewId: preview.previewId, confirmed: false });
    const afterRefusals = await dbDigest();
    const imported = await sim.savefile.importSavefile(text, {
      previewId: preview.previewId,
      confirmed: true,
    });
    const afterImport = await dbDigest();
    const live = {
      paused: sim.params.paused,
      controls: { ...sim.controls },
      keyCount: sim.keys.size,
      modes: sim.modes.listVehicles().map((entry) => entry.mode),
      seat: sim.modes.seat,
      openSegments: sim.modes.openSegments().length,
      hero: { x: sim.state.x, z: sim.state.z, yaw: sim.state.yaw },
      xpBalance: sim.missions.progress.snapshot().xpBalance,
      entryIds: sim.missions.progress.snapshot().entries.map((entry) => entry.entryId),
      daily: {
        dailyDate: sim.missions.daily.snapshot().set?.dailyDate ?? null,
        rewardCount: (sim.missions.daily.snapshot().rewardRegistry || []).length,
      },
      economyTick: sim.economy.clock.tick,
      settlementCount: sim.economy.ledger.snapshot().settlements.length,
      settingsBinding: sim.settings.controlPreferences.bindings.TAKE_MANUAL,
      settingsVersion: sim.settings.snapshot().version,
      checkpointCount: await sim.persistence.count('checkpoints'),
      progressRowCount: await sim.persistence.count('progress'),
      settingsRows: await sim.persistence.count('settings'),
      checkpointGeneration: sim.checkpoints.status().boot.restore
        ? sim.checkpoints.status().boot.restore.generation
        : null,
      reloadScheduled: sim.savefile.status().reloadScheduled,
    };
    const previewAgain = sim.savefile.preview(text);
    const importedAgain = await sim.savefile.importSavefile(text, {
      previewId: previewAgain.previewId,
      confirmed: true,
    });
    const liveAgain = {
      paused: sim.params.paused,
      controls: { ...sim.controls },
      keyCount: sim.keys.size,
      modes: sim.modes.listVehicles().map((entry) => entry.mode),
      xpBalance: sim.missions.progress.snapshot().xpBalance,
      entryIds: sim.missions.progress.snapshot().entries.map((entry) => entry.entryId),
      daily: {
        dailyDate: sim.missions.daily.snapshot().set?.dailyDate ?? null,
        rewardCount: (sim.missions.daily.snapshot().rewardRegistry || []).length,
      },
      economyTick: sim.economy.clock.tick,
      settlementCount: sim.economy.ledger.snapshot().settlements.length,
      settingsBinding: sim.settings.controlPreferences.bindings.TAKE_MANUAL,
      checkpointCount: await sim.persistence.count('checkpoints'),
      progressRowCount: await sim.persistence.count('progress'),
    };
    return {
      current,
      preview: {
        ok: preview.ok,
        code: preview.code || null,
        previewId: preview.previewId,
        summary: preview.ok ? preview.summary : null,
        replaces: preview.ok ? preview.replaces : null,
        writes: preview.writes,
      },
      previewUnchanged: beforePreview === afterPreview,
      noPreview: { ok: noPreview.ok, code: noPreview.code || null },
      noConfirm: { ok: noConfirm.ok, code: noConfirm.code || null, reason: noConfirm.reason || null },
      refusalsUnchanged: beforePreview === afterRefusals,
      imported: {
        ok: imported.ok,
        code: imported.code || null,
        reason: imported.reason || null,
        status: imported.status,
        committed: imported.committed,
        durable: imported.durable,
        published: imported.published,
        previewId: imported.previewId,
        xpBalanceMicroXp: imported.xpBalanceMicroXp,
        previousXpBalanceMicroXp: imported.previousXpBalanceMicroXp,
        xpDelta: imported.xpDelta,
        dailyRewardCount: imported.dailyRewardCount,
        previousDailyRewardCount: imported.previousDailyRewardCount,
        dailyRewardCountUnchanged: imported.dailyRewardCountUnchanged,
        economicRevision: imported.economicRevision,
        previousEconomicRevision: imported.previousEconomicRevision,
        economicRevisionUnchanged: imported.economicRevisionUnchanged,
        rewardsReapplied: imported.rewardsReapplied,
        offlineTicksCredited: imported.offlineTicksCredited,
        offlineIncomeMinorUnits: imported.offlineIncomeMinorUnits,
        launch: imported.launch,
        writes: imported.writes,
      },
      live,
      afterImportChanged: beforePreview !== afterImport,
      previewAgain: { ok: previewAgain.ok, previewId: previewAgain.previewId, summaryTick: previewAgain.summary?.tick ?? null },
      importedAgain: {
        ok: importedAgain.ok,
        code: importedAgain.code || null,
        reason: importedAgain.reason || null,
        xpDelta: importedAgain.xpDelta,
        xpBalanceMicroXp: importedAgain.xpBalanceMicroXp,
        previousXpBalanceMicroXp: importedAgain.previousXpBalanceMicroXp,
        dailyRewardCount: importedAgain.dailyRewardCount,
        previousDailyRewardCount: importedAgain.previousDailyRewardCount,
        dailyRewardCountUnchanged: importedAgain.dailyRewardCountUnchanged,
        economicRevision: importedAgain.economicRevision,
        previousEconomicRevision: importedAgain.previousEconomicRevision,
        economicRevisionUnchanged: importedAgain.economicRevisionUnchanged,
        rewardsReapplied: importedAgain.rewardsReapplied,
        offlineTicksCredited: importedAgain.offlineTicksCredited,
      },
      liveAgain,
    };
  })()`);

  check(imported.preview.ok === true, `preview must succeed (${imported.preview.code})`, failures);
  check(imported.preview.writes === 0 && imported.previewUnchanged === true, 'preview must write nothing', failures);
  if (imported.preview.ok) {
    check(imported.preview.summary.tick === seeded.tick, 'preview summary tick must match export', failures);
    check(imported.preview.summary.xp.totalBalanceMicroXp === 100000000, 'preview summary XP must match export', failures);
    check(imported.preview.summary.sessions.length === 1, 'preview summary must list sessions', failures);
    check(imported.preview.summary.company.ACADEMY.present === true && imported.preview.summary.kpi.ACADEMY.present === true,
      'preview summary must report company/KPI slots', failures);
    check(imported.preview.summary.profile.ACADEMY.profileId === 'profile-academy-local',
      'preview summary must report profile', failures);
    check(imported.preview.replaces.replacesCurrentProgress === true && imported.preview.replaces.xpPenalty === false,
      'preview must state replacement (not an XP penalty)', failures);
    check(imported.preview.replaces.currentState && imported.preview.replaces.currentState.xpBalanceMicroXp === 151000000,
      'preview must report current replaced state', failures);
    check(imported.preview.summary.checksum === exported.checksum
      && imported.preview.summary.sizes.totalBytes === exported.sizes.totalBytes,
      'preview must report exact checksum/sizes', failures);
  }
  check(imported.noPreview.ok === false && imported.noPreview.code === 'PREVIEW_REQUIRED',
    'import without previewId must return PREVIEW_REQUIRED', failures);
  check(imported.noConfirm.ok === false && imported.noConfirm.code === 'PREVIEW_REQUIRED'
    && imported.noConfirm.reason === 'CONFIRMATION_REQUIRED',
  'import without confirmation must require confirmation', failures);
  check(imported.refusalsUnchanged === true, 'preview/confirmation refusals must leave DB byte-identical', failures);
  check(imported.imported.ok === true, `confirmed import must succeed (${imported.imported.code} ${imported.imported.reason})`, failures);
  check(imported.imported.committed === true && imported.imported.durable === true && imported.imported.published === true,
    'import must report committed/durable/published', failures);
  // The fresh isolated DB has no durable progress row before this first import,
  // so the imported balance (100M) is the delta from the empty durable baseline.
  check(imported.imported.xpBalanceMicroXp === 100000000
    && imported.imported.previousXpBalanceMicroXp === null
    && imported.imported.xpDelta === 100000000,
  'import must replace XP and report the delta from the previous durable state', failures);
  check(imported.imported.rewardsReapplied === 0 && imported.imported.offlineTicksCredited === 0
    && imported.imported.offlineIncomeMinorUnits === 0,
  'import must never reapply rewards or credit offline time', failures);
  check(imported.imported.launch && imported.imported.launch.paused === true
    && imported.imported.launch.mode === 'AUTO' && imported.imported.launch.inputReleased === true
    && imported.imported.launch.manualVehicles === 0,
  'import launch must be PAUSED/AUTO with input released and zero MANUAL vehicles', failures);
  check(imported.afterImportChanged === true, 'confirmed import must change durable rows', failures);
  check(imported.live.paused === true, 'live game must be PAUSED after import', failures);
  check(imported.live.controls.gas === 0 && imported.live.controls.brake === 0
    && imported.live.controls.turn === 0 && imported.live.controls.handbrake === 0
    && imported.live.keyCount === 0,
  'live input must be released after import', failures);
  check(imported.live.modes.every((mode) => mode === 'AUTO') && imported.live.seat === null
    && imported.live.openSegments === 0,
  'live modes must be AUTO with no open segment after import', failures);
  check(imported.live.xpBalance === 100000000
    && JSON.stringify(imported.live.entryIds) === JSON.stringify(seeded.progress.entryIds),
  'live XP ledger must be replaced by exported entries only', failures);
  check(imported.live.daily.rewardCount === seeded.daily.rewardCount
    && imported.live.daily.dailyDate === seeded.daily.dailyDate,
  'live daily state must match exported set', failures);
  check(imported.live.economyTick === seeded.economyTick && imported.live.settlementCount === 1,
    'live economy must be replaced by exported tick/ledger', failures);
  check(imported.live.settingsBinding === 'F6' && imported.live.settingsVersion === seeded.settingsVersion,
    'live settings must be restored to exported version', failures);
  check(Math.abs(imported.live.hero.x - seeded.hero.x) < 1e-6
    && Math.abs(imported.live.hero.z - seeded.hero.z) < 1e-6
    && Math.abs(imported.live.hero.yaw - seeded.hero.yaw) < 1e-6,
  'live hero pose must be restored from exported generation', failures);
  check(imported.live.checkpointCount === 1 && imported.live.progressRowCount === 5 && imported.live.settingsRows === 1,
    'durable rows must be replaced (one checkpoint/progress set/settings)', failures);
  check(imported.live.reloadScheduled === false, 'aligned same-tick import must hot-publish without reload', failures);

  check(imported.previewAgain.ok === true, 'second preview must succeed', failures);
  check(imported.importedAgain.ok === true,
    `second identical import must succeed (${imported.importedAgain.code} ${imported.importedAgain.reason})`, failures);
  check(imported.importedAgain.xpDelta === 0 && imported.importedAgain.xpBalanceMicroXp === 100000000
    && imported.importedAgain.previousXpBalanceMicroXp === 100000000,
  'second identical import must report xpDelta 0', failures);
  check(imported.importedAgain.dailyRewardCount === imported.imported.dailyRewardCount
    && imported.importedAgain.dailyRewardCountUnchanged === true,
  'second identical import must leave daily reward count unchanged', failures);
  check(imported.importedAgain.economicRevision === imported.imported.economicRevision
    && imported.importedAgain.previousEconomicRevision === imported.imported.economicRevision
    && imported.importedAgain.economicRevisionUnchanged === true,
  'second identical import must report the same economic revision', failures);
  check(imported.importedAgain.rewardsReapplied === 0 && imported.importedAgain.offlineTicksCredited === 0,
    'second import must not replay rewards or offline time', failures);
  check(imported.liveAgain.paused === true && imported.liveAgain.controls.gas === 0
    && imported.liveAgain.keyCount === 0 && imported.liveAgain.modes.every((mode) => mode === 'AUTO'),
  'second import launch must stay PAUSED/AUTO with input released', failures);
  check(imported.liveAgain.xpBalance === 100000000
    && JSON.stringify(imported.liveAgain.entryIds) === JSON.stringify(seeded.progress.entryIds)
    && imported.liveAgain.daily.rewardCount === seeded.daily.rewardCount
    && imported.liveAgain.economyTick === seeded.economyTick
    && imported.liveAgain.settlementCount === 1
    && imported.liveAgain.settingsBinding === 'F6',
  'second import must keep restored state identical without duplication', failures);
  check(imported.liveAgain.checkpointCount === 1 && imported.liveAgain.progressRowCount === 5,
    'second import must still have one checkpoint and one progress row set', failures);

  const result = {
    ready,
    seeded,
    exported: {
      dbUnchanged: exported.dbUnchanged,
      claimsBrowserWrite: exported.claimsBrowserWrite,
      writes: exported.writes,
      fileReadyForDownload: exported.fileReadyForDownload,
      checksum: exported.checksum,
      sizes: exported.sizes,
      events: exported.events,
      summary: {
        sessions: exported.summary.sessions,
        tick: exported.summary.tick,
        xp: exported.summary.xp,
        daily: exported.summary.daily,
        companyPresent: exported.summary.company.ACADEMY.present,
        kpiPresent: exported.summary.kpi.ACADEMY.present,
        profile: exported.summary.profile.ACADEMY,
      },
    },
    mutated: {
      tick: mutated.tick,
      xpBalance: mutated.xpBalance,
      settlementCount: mutated.settlementCount,
      settingsBinding: mutated.settingsBinding,
      hero: mutated.hero,
    },
    rejectionChecks,
    preview: imported.preview.ok ? {
      ok: true,
      previewId: imported.preview.previewId,
      writes: imported.preview.writes,
      replaces: {
        replacesCurrentProgress: imported.preview.replaces.replacesCurrentProgress,
        xpPenalty: imported.preview.replaces.xpPenalty,
        currentState: imported.preview.replaces.currentState,
      },
    } : imported.preview,
    imported: {
      ...imported.imported,
      live: imported.live,
      previewAgain: imported.previewAgain,
      second: imported.importedAgain,
      liveAgain: imported.liveAgain,
    },
    failures,
    consoleErrors: errors.slice(0, 5),
  };
  console.log('savefile probe:', JSON.stringify(result, null, 2));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 3).join(' | '));
  if (errors.length) console.error('console errors:', errors.slice(0, 5).join(' | '));

  if (!failures.length && !errors.length) {
    console.log('✓ savefile export/preview/atomic import browser probe passed');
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
