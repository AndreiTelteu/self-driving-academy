#!/usr/bin/env node
/**
 * Headless smoke test — no npm dependencies.
 *
 * Starts the static server, launches Chrome/Chromium through the DevTools
 * protocol, waits for the first frame, checks `sim.data().frames`, captures a
 * screenshot, and fails on uncaught errors or a stuck boot overlay.
 *
 *   npm run test:smoke
 *   CHROME_PATH="C:\\...\\chrome.exe" npm run test:smoke
 *
 * Requires a Chrome/Chromium with WebGL2 (software rendering is fine). Set
 * `SMOKE_KEEP=1` to keep the screenshot and browser profile for inspection.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 5199);
const DEBUG_PORT = Number(process.env.SMOKE_DEBUG_PORT || 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const ARTIFACTS = join(root, 'artifacts');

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
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function main() {
  const chrome = await findChrome();
  if (!chrome) throw new Error('No Chrome/Chromium found. Set CHROME_PATH.');

  const server = spawn(process.execPath, [join(root, 'tools', 'serve.mjs')], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => process.env.SMOKE_VERBOSE && process.stdout.write(d));
  server.stderr.on('data', (d) => process.stderr.write(d));
  await waitFor(`${BASE}/`);

  const profile = await mkdtemp(join(tmpdir(), 'eden-smoke-'));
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
    if (!process.env.SMOKE_KEEP) await rm(profile, { recursive: true, force: true }).catch(() => {});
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
  const page = list.find((t) => t.type === 'page');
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
      errors.push(message.params.args.map((a) => a.value ?? a.description).join(' '));
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'warning') {
      warnings.push(message.params.args.map((a) => a.value ?? a.description).join(' '));
    }
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.result?.exceptionDetails) throw new Error(result.result.exceptionDetails.text);
    return result.result?.result?.value;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  const query = process.env.SMOKE_QUERY || '?test';
  await send('Page.navigate', { url: `${BASE}/${query}` });

  const deadline = Date.now() + 120000;
  let data = null;
  let boot = null;
  while (Date.now() < deadline) {
    if (errors.length) break;
    data = await evaluate('window.sim ? window.sim.data() : null').catch(() => null);
    boot = await evaluate(`({fail:window.FAIL||null,hidden:document.getElementById('loading').hidden,stage:document.getElementById('stage').textContent})`).catch(() => null);
    if (data?.frames > 2 && boot?.hidden) break;
    await sleep(500);
  }

  await mkdir(ARTIFACTS, { recursive: true });

  // Interaction pass: keys must reach the same paths a player uses.
  const key = async (code, keyValue, type = 'keyDown') => {
    await send('Input.dispatchKeyEvent', {
      type,
      code,
      key: keyValue,
      windowsVirtualKeyCode: keyValue.length === 1 ? keyValue.toUpperCase().charCodeAt(0) : 0,
      nativeVirtualKeyCode: keyValue.length === 1 ? keyValue.toUpperCase().charCodeAt(0) : 0,
    });
  };
  const press = async (code, keyValue) => {
    await key(code, keyValue);
    await key(code, keyValue, 'keyUp');
  };
  let interaction = null;
  if (data?.frames > 2 && boot?.hidden && !errors.length) {
    await press('Enter', 'Enter');
    await sleep(2200);
    await key('KeyW', 'w');
    await sleep(1600);
    await key('KeyW', 'w', 'keyUp');
    await press('KeyC', 'c');
    await sleep(300);
    interaction = await evaluate(`({
      race: window.sim.race.mode,
      speed: Math.round((window.sim.state.speed||0)*10)/10,
      cam: window.sim.params.cam,
      started: window.sim.started,
      paused: window.sim.params.paused,
      studio: window.sim.studio,
      atlas: !!window.sim.atlas?.open,
      fps: window.sim.data().fps
    })`);
    await press('Escape', 'Escape');
    await sleep(250);
    interaction.paused = await evaluate('window.sim.params.paused');
    await press('Escape', 'Escape');
    await sleep(200);
    await press('Tab', 'Tab');
    await sleep(300);
    interaction.atlas = await evaluate('!!window.sim.atlas?.open');
    await press('Tab', 'Tab');
    await press('KeyI', 'i');
    await sleep(250);
    interaction.studio = await evaluate('window.sim.studio');
    await press('KeyI', 'i');
    await sleep(150);
    interaction.studioAfter = await evaluate('window.sim.studio');
  }

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (shot.result?.data) {
    await writeFile(join(ARTIFACTS, 'smoke.png'), Buffer.from(shot.result.data, 'base64'));
  }

  console.log('boot:', JSON.stringify(boot));
  console.log('sim.data():', JSON.stringify(data));
  if (interaction) console.log('interaction:', JSON.stringify(interaction));
  if (warnings.length) console.log('warnings:', warnings.slice(0, 5).join(' | '));
  const raceOk = interaction
    ? interaction.race !== 'free' && interaction.started && interaction.speed > 1 &&
      interaction.paused === true && interaction.atlas === true &&
      interaction.studio === true && interaction.studioAfter === false
    : true;
  if (data?.frames > 2 && boot?.hidden && !errors.length && raceOk) {
    console.log(`✓ first frame reached (${data.frames} frames, ${data.fps} fps, ${data.draw} draws, ${data.tris} tris)`);
    console.log(`✓ screenshot: ${join('artifacts', 'smoke.png')}`);
    ws.close();
    await cleanup(0);
  } else {
    if (boot?.fail) console.error('✗ page error:', boot.fail);
    if (!raceOk) console.error('✗ interaction checks failed (race/pause/atlas/photo)');
    for (const error of errors.slice(0, 10)) console.error('✗ console:', error);
    console.error('✗ smoke test failed');
    ws.close();
    await cleanup(1);
  }
}

main().catch(async (error) => {
  console.error(error);
  process.exit(1);
});
