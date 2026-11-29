import { execFileSync } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * PBI 287 live-game frame probe.
 *
 * Serves the production `dist/` build and measures `requestAnimationFrame` on the real game shell
 * (start screen -> Joacă -> PLAYING), not the stripped 220 fleet harness. Headed Chrome is required:
 * a headless SwiftShader page is not the release experience. Without Playwright the result is
 * NOT_RUN, never a fake PASS.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), '..'),
  dist = join(root, 'dist'),
  evidence = join(root, 'Docs', 'Evidence', '287-v4-final-qa'),
  jsonFile = join(evidence, 'live-performance.json'),
  markdownFile = join(evidence, 'live-performance.md'),
  seconds = Number(process.env.SDA_FPS_SECONDS ?? 30),
  viewportWidth = Number(process.env.SDA_FPS_WIDTH ?? 1920),
  viewportHeight = Number(process.env.SDA_FPS_HEIGHT ?? 1080);

async function loadPlaywright() {
  const explicit = process.env.PLAYWRIGHT_MODULE;
  const candidates = [
    explicit,
    'playwright',
    'C:/Users/aandr/AppData/Local/npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright',
    'C:/Users/aandr/Sites/exim-pilot/web/node_modules/playwright',
  ].filter((candidate) => typeof candidate === 'string' && candidate.length > 0);
  for (const candidate of candidates) {
    try {
      if (/^[A-Za-z]:[\\/]/.test(candidate) || candidate.includes(sep)) {
        const resolved = resolve(candidate);
        const entry = /\.(?:c|m)?js$/.test(resolved) ? resolved : join(resolved, 'index.js');
        return await import(pathToFileURL(entry).href);
      }
      return await import(candidate);
    } catch {
      // Try the next documented location; no fake browser is returned.
    }
  }
  return null;
}

function mimeType(file) {
  return (
    {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json',
      '.png': 'image/png',
      '.svg': 'image/svg+xml',
      '.wasm': 'application/wasm',
      '.glb': 'model/gltf-binary',
      '.ktx2': 'image/ktx2',
    }[extname(file)] ?? 'application/octet-stream'
  );
}

async function serve(directoryPath) {
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'GET') {
        response.writeHead(405).end();
        return;
      }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);
      const file = resolve(directoryPath, '.' + (pathname === '/' ? '/index.html' : pathname));
      if (!file.startsWith(directoryPath + sep) || !(await stat(file)).isFile()) {
        response.writeHead(404).end();
        return;
      }
      const data = await readFile(file);
      response.writeHead(200, {
        'Content-Type': mimeType(file),
        'Cache-Control': 'no-store',
        'Content-Length': data.length,
      });
      response.end(data);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  const address = server.address();
  const origin = `http://127.0.0.1:${
    typeof address === 'object' && address !== null ? address.port : 0
  }`;
  return { server, origin };
}

function commit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

async function main() {
  await mkdir(evidence, { recursive: true });
  const base = {
    version: '287-live-game-fps-v1',
    generatedAt: new Date().toISOString(),
    commit: commit(),
    build: 'dist production',
    viewport: { width: viewportWidth, height: viewportHeight, dpr: 1 },
    seconds,
    method:
      'headed Chrome, production dist, real shell (Joacă), requestAnimationFrame p50/p95; shell costs from __v3Composition.read().shellCosts',
  };
  if (!(await stat(join(dist, 'index.html')).catch(() => null))) {
    const result = {
      ...base,
      status: 'NOT_RUN',
      reason: 'dist/index.html is missing; run npm run build',
    };
    await writeFile(jsonFile, JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result));
    return;
  }
  const playwright = await loadPlaywright();
  if (playwright === null) {
    const result = { ...base, status: 'NOT_RUN', reason: 'Playwright is not installed' };
    await writeFile(jsonFile, JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result));
    return;
  }
  const { chromium } = playwright.default ?? playwright;
  const { server, origin } = await serve(dist);
  let browser;
  try {
    browser = await chromium.launch({
      headless: process.env.PLAYWRIGHT_HEADLESS === '1',
      channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome',
      args: ['--window-size=1920,1080', '--disable-backgrounding-occluded-windows'],
    });
    const context = await browser.newContext({
      viewport: { width: viewportWidth, height: viewportHeight },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.goto(`${origin}/?debug=1`, { waitUntil: 'load' });
    await page.waitForFunction(() => globalThis.__v3Composition?.ready() === true, null, {
      timeout: 180000,
    });
    const play = page.getByRole('button', { name: 'Joacă', exact: true });
    await play.click();
    await page.waitForFunction(
      () => (globalThis.__v3Composition?.read?.()?.tick ?? 0) > 120,
      null,
      { timeout: 180000 },
    );
    const run = await page.evaluate(async (measurementSeconds) => {
      const frames = [];
      let last = performance.now();
      const deadline = last + measurementSeconds * 1000;
      await new Promise((done) => {
        const step = (now) => {
          frames.push(now - last);
          last = now;
          if (now >= deadline) done();
          else globalThis.requestAnimationFrame(step);
        };
        globalThis.requestAnimationFrame(step);
      });
      const sorted = frames.slice(1).sort((a, b) => a - b);
      const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
      const read = globalThis.__v3Composition?.read?.() ?? null;
      const stats = globalThis.__v3Composition?.stats?.() ?? null;
      const backend = globalThis.__v3Composition?.backend?.() ?? null;
      return {
        frames: sorted.length,
        fps: +(1000 / at(0.5)).toFixed(1),
        frameMs: {
          mean: +(sorted.reduce((sum, value) => sum + value, 0) / sorted.length).toFixed(2),
          p50: +at(0.5).toFixed(2),
          p95: +at(0.95).toFixed(2),
          max: +sorted[sorted.length - 1].toFixed(2),
        },
        tick: read?.tick ?? null,
        shellCosts: read?.shellCosts ?? null,
        compositionCosts: read?.costs ?? null,
        stats,
        backend,
        canvas: (() => {
          const canvas = globalThis.document.querySelector('canvas.game-canvas');
          return canvas ? [canvas.clientWidth, canvas.clientHeight] : null;
        })(),
      };
    }, seconds);
    const result = {
      ...base,
      status: 'MEASURED',
      ...run,
      pageErrors: errors,
      limitations: [
        'O singură mașină și un singur profil de browser; nu înlocuiește un playtest cu participanți.',
        'Ecranul de start rămâne același build de producție; se măsoară doar fereastra de joc.',
        'Gate-ul 220 măsoară un harness de flotă cu cameră fixă, nu shell-ul complet.',
      ],
    };
    await writeFile(jsonFile, JSON.stringify(result, null, 2) + '\n');
    const meanFps = (1000 / result.frameMs.mean).toFixed(1);
    const tickP50 = result.shellCosts?.tick?.p50Ms;
    const worldP50 = result.shellCosts?.systems?.world?.p50Ms;
    const lines = [
      '# PBI 287 — jocul live, FPS pe hardware real',
      '',
      `- Revizie: \`${result.commit}\``,
      `- Build: ${result.build} (${result.viewport.width}×${result.viewport.height}, DPR 1)`,
      `- Metodă: ${result.method}`,
      `- Rezultat: **${result.fps} FPS p50**, ${meanFps} FPS mediu (p50 ${result.frameMs.p50} ms, p95 ${result.frameMs.p95} ms, max ${result.frameMs.max} ms)`,
      `- Tick shell: p50 ${typeof tickP50 === 'number' ? tickP50.toFixed(1) : '—'} ms; world p50 ${typeof worldP50 === 'number' ? worldP50.toFixed(1) : '—'} ms`,
      '',
      'Limitări:',
      ...result.limitations.map((line) => `- ${line}`),
      '',
    ];
    await writeFile(markdownFile, lines.join('\n'));
    console.log(JSON.stringify({ ...result, shellCosts: undefined, compositionCosts: undefined }));
  } finally {
    await browser?.close().catch(() => undefined);
    await new Promise((done) => server.close(done));
  }
}

await main();
