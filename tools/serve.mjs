#!/usr/bin/env node
/**
 * Minimal static server for local play and for agent smoke tests.
 * No dependencies. Serves the repository root so `/src` and `/public` behave
 * exactly like a static host; `/` maps to index.html.
 *
 *   npm run dev            # http://localhost:5173
 *   PORT=8080 npm run dev
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const root = normalize(join(dirname(fileURLToPath(import.meta.url)), '..'));
const port = Number(process.env.PORT || 5173);

const MIME = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.md': 'text/markdown; charset=utf-8',
}));

function resolveRequest(pathname) {
  const decoded = decodeURIComponent(pathname.split('?')[0]);
  const relative = normalize(decoded).replace(/^([/\\])+/, '');
  const absolute = join(root, relative || 'index.html');
  if (!absolute.startsWith(root + sep) && absolute !== root) return null;
  return absolute;
}

const server = createServer(async (request, response) => {
  try {
    let file = resolveRequest(request.url || '/');
    if (!file) {
      response.writeHead(403).end('Forbidden');
      return;
    }
    let info = await stat(file).catch(() => null);
    if (info?.isDirectory()) {
      file = join(file, 'index.html');
      info = await stat(file).catch(() => null);
    }
    if (!info?.isFile()) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    const body = await readFile(file);
    response.writeHead(200, {
      'content-type': MIME.get(extname(file).toLowerCase()) || 'application/octet-stream',
      'content-length': body.length,
      'cache-control': 'no-store',
      // Keep the door open for SharedArrayBuffer-based experiments in tests.
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
      'cross-origin-resource-policy': 'cross-origin',
    });
    response.end(body);
  } catch (error) {
    response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end(String(error));
  }
});

server.listen(port, () => {
  console.log(`SHUTO / EDENFALL → http://localhost:${port}`);
});
