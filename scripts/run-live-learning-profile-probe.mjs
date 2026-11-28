import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * PBI 274 browser probe.
 *
 * Chromium runs the real 272 telemetry, 273 learning pipeline, 109 store, 110 activation, 205 barrier,
 * 079 notifications, 104 explanation and the 274 profile dialog. The invalid import is exercised
 * against the same store; no fake PASS is written when Playwright or the browser is unavailable.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const directory = join(root, 'Docs', 'Evidence', '274-live-learning-profile');
const browserJson = join(directory, 'browser.json');
const browserMarkdown = join(directory, 'browser.md');
const screenshots = join(directory, 'screenshots');
const buildDirectory = join(root, '.pbi-validation-274', 'browser');
const VERSION = '274-live-learning-profile-browser-v1';

async function loadPlaywright() {
  const explicit = process.env.PLAYWRIGHT_MODULE;
  const candidates = [];
  if (explicit) candidates.push(explicit);
  candidates.push('playwright');
  if (process.platform === 'win32')
    candidates.push('C:/Users/aandr/Sites/exim-pilot/web/node_modules/playwright');
  for (const candidate of candidates) {
    try {
      if (candidate === 'playwright') return await import(candidate);
      const resolved = resolve(candidate);
      const entry = /\.(?:c|m)?js$/.test(resolved) ? resolved : join(resolved, 'index.js');
      return await import(pathToFileURL(entry).href);
    } catch {
      // Try the next real module path; never fabricate a run.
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
      if (pathname === '/favicon.ico') {
        response.writeHead(204).end();
        return;
      }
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
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  const address = server.address();
  const origin = `http://127.0.0.1:${
    typeof address === 'object' && address !== null ? address.port : 0
  }`;
  return { server, origin };
}

function markdown(result) {
  if (!result.run) {
    return `# 274 — proba de browser a interfeței live de learning și profil

Generată de \`npm run learning:profile:probe\`.

**NOT_RUN** — ${result.reason}

Niciun PASS nu este simulat.
`;
  }
  const run = result.run;
  const checks = run.checks
    .map(
      (entry) =>
        `| \`${entry.name}\` | ${entry.pass ? 'PASS' : 'FAIL'} | ${entry.expected} | ${entry.actual} | ${entry.detail} |`,
    )
    .join('\n');
  return `# 274 — proba de browser a interfeței live de learning și profil

Generată de \`npm run learning:profile:probe\`; Chromium ${run.browser}, viewport ${run.viewport}.
Fixture: \`${run.fixtureVersion}\`. Rulează modulele reale 272/273/103/109/110/205/079/104/274 peste
harta reală; numai transportul \`worker_threads\` este harness-ul determinist folosit și de 273.

Capturi: ${(run.screenshots ?? []).map((file) => `[${file}](${file})`).join(', ')}.

## Rezultat

| Fapt | Valoare |
| --- | --- |
| Notificări | ${(run.notificationKinds ?? []).join(', ')} |
| Versiune publicată | \`${run.versionId ?? '—'}\` |
| Profil | ${run.profile?.rows ?? '—'} rânduri, ${run.profile?.observed ?? '—'} observate, ${run.profile?.unobserved ?? '—'} neobservate, ${run.profile?.reserved ?? '—'} rezervate |
| Istoric | ${run.history?.versions ?? '—'} versiuni, ${run.history?.changes ?? '—'} modificări, restore ${run.history?.restoreStatus ?? '—'} |
| Import invalid | ${run.import?.invalidStatus ?? '—'} · ${run.import?.versionsBefore ?? '—'} → ${run.import?.versionsAfter ?? '—'} versiuni |

## Verificări

| Check | Verdict | Expected | Actual | Detaliu |
| --- | --- | --- | --- | --- |
${checks}

Final: **${result.status}** — ${result.reason ?? 'toate verificările reale au trecut'}.
`;
}

const generatedAt = new Date().toISOString();
const playwright = await loadPlaywright();
await mkdir(directory, { recursive: true });
await mkdir(screenshots, { recursive: true });

if (playwright === null) {
  const result = {
    version: VERSION,
    generatedAt,
    status: 'NOT_RUN',
    reason:
      'Playwright is not installed in this checkout (no `playwright` module, no PLAYWRIGHT_MODULE and no exim-pilot fallback).',
    run: null,
  };
  await writeFile(browserJson, `${JSON.stringify(result, null, 2)}\n`);
  await writeFile(browserMarkdown, markdown(result));
  console.log(`Wrote ${browserJson}`);
  console.log(`Wrote ${browserMarkdown}`);
  console.log('Live learning profile probe NOT_RUN: Playwright is not installed.');
  process.exit(0);
}

const { build } = await import('vite');
await build({
  configFile: join(root, 'vite.config.ts'),
  logLevel: 'error',
  build: {
    outDir: buildDirectory,
    emptyOutDir: true,
    rollupOptions: { input: join(root, 'tests', 'browser', 'live-learning-profile', 'index.html') },
  },
});

const { server, origin } = await serve(buildDirectory);
const { chromium } = playwright.default ?? playwright;
const executablePath =
  process.env.PLAYWRIGHT_EXECUTABLE ??
  (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : null);
const channel = process.env.PLAYWRIGHT_CHANNEL || undefined;
let browser;
try {
  browser = await chromium.launch({
    headless: process.env.PLAYWRIGHT_HEADED === '1' ? false : true,
    ...(executablePath === null ? {} : { executablePath }),
    ...(channel === undefined ? {} : { channel }),
    args: [
      '--disable-gpu-sandbox',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-frame-rate-limit',
      '--disable-gpu-vsync',
      '--disable-features=CalculateNativeWinOcclusion',
    ],
  });
} catch (error) {
  server.close();
  const result = {
    version: VERSION,
    generatedAt,
    status: 'NOT_RUN',
    reason: `Browser launch failed: ${error instanceof Error ? error.message : String(error)}`,
    run: null,
  };
  await writeFile(browserJson, `${JSON.stringify(result, null, 2)}\n`);
  await writeFile(browserMarkdown, markdown(result));
  console.log(`Wrote ${browserJson}`);
  console.log(`Wrote ${browserMarkdown}`);
  console.log('Live learning profile probe NOT_RUN: browser launch failed.');
  process.exit(0);
}

const pageErrors = [];
const consoleErrors = [];
const captured = [];
let activePage = null;
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  activePage = page;
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  await page.bringToFront();
  await page.goto(`${origin}/tests/browser/live-learning-profile/index.html`, {
    waitUntil: 'load',
    timeout: 120000,
  });
  await page.waitForFunction(
    () =>
      globalThis.__liveLearningProfileProbe?.fixtureVersion ===
      '274-live-learning-profile-browser-v1',
    null,
    { timeout: 30000, polling: 100 },
  );
  await page.waitForFunction(
    () => {
      const probe = globalThis.__liveLearningProfileProbe;
      return probe !== undefined && (probe.status === 'PASS' || probe.status === 'FAIL');
    },
    null,
    { timeout: 180000, polling: 100 },
  );
  const state = await page.evaluate(() => globalThis.__liveLearningProfileProbe);
  const checks = [...state.checks];
  checks.push(
    {
      name: 'fixture-status',
      expected: 'PASS',
      actual: state.status,
      pass: state.status === 'PASS',
      detail: `terminal fixture status ${state.status}`,
    },
    {
      name: 'no-page-errors',
      expected: 0,
      actual: pageErrors.length,
      pass: pageErrors.length === 0,
      detail: pageErrors.length === 0 ? 'no page errors' : pageErrors.join(' | '),
    },
    {
      name: 'no-console-errors',
      expected: 0,
      actual: consoleErrors.length,
      pass: consoleErrors.length === 0,
      detail: consoleErrors.length === 0 ? 'no console errors' : consoleErrors.join(' | '),
    },
  );
  const pass = state.status === 'PASS' && checks.every((entry) => entry.pass);
  await page.screenshot({ path: join(screenshots, 'profile-dialog.png'), timeout: 120000 });
  captured.push('screenshots/profile-dialog.png');
  await page.keyboard.press('Escape').catch(() => undefined);
  await page.waitForTimeout(250);
  await page.screenshot({
    path: join(screenshots, 'notifications.png'),
    fullPage: false,
    timeout: 120000,
  });
  captured.push('screenshots/notifications.png');

  const run = {
    browser: await browser.version(),
    viewport: '1440x900',
    fixtureVersion: state.fixtureVersion,
    contract: state.contract,
    tick: state.tick,
    notificationKinds: state.notificationKinds,
    versionId: state.versionId,
    profile: state.profile,
    history: state.history,
    import: state.import,
    checks,
    trace: state.trace,
    pageErrors,
    consoleErrors,
    screenshots: captured,
  };
  const result = {
    version: VERSION,
    generatedAt,
    status: pass ? 'PASS' : 'FAIL',
    reason: pass ? null : (state.error ?? 'one or more real browser checks failed; see checks'),
    run,
  };
  await writeFile(browserJson, `${JSON.stringify(result, null, 2)}\n`);
  await writeFile(browserMarkdown, markdown(result));
  console.log(`Wrote ${browserJson}`);
  console.log(`Wrote ${browserMarkdown}`);
  console.log(
    `Live learning profile browser probe ${result.status}: ${checks.filter((entry) => entry.pass).length}/${checks.length} checks`,
  );
  if (!pass) process.exitCode = 1;
} catch (error) {
  let diagnostics = null;
  if (activePage !== null) {
    try {
      diagnostics = await activePage.evaluate(() => ({
        bodyText: globalThis.document?.body?.innerText?.slice(0, 1200) ?? '',
        probe: globalThis.__liveLearningProfileProbe ?? null,
      }));
      await activePage.screenshot({
        path: join(screenshots, 'failure.png'),
        timeout: 120000,
      });
      captured.push('screenshots/failure.png');
    } catch {
      diagnostics = null;
    }
  }
  const result = {
    version: VERSION,
    generatedAt,
    status: 'FAIL',
    reason: error instanceof Error ? (error.stack ?? error.message) : String(error),
    run: {
      checks: [],
      pageErrors,
      consoleErrors,
      diagnostics,
      screenshots: captured,
    },
  };
  await writeFile(browserJson, `${JSON.stringify(result, null, 2)}\n`);
  await writeFile(browserMarkdown, markdown(result));
  console.log(`Wrote ${browserJson}`);
  console.log(`Wrote ${browserMarkdown}`);
  console.log(`Live learning profile browser probe FAIL: ${result.reason.split('\n')[0]}`);
  process.exitCode = 1;
} finally {
  await browser.close().catch(() => undefined);
  server.close();
}
