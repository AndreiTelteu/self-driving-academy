#!/usr/bin/env node
/**
 * Static verification for the agent-first layout.
 *
 *  1. every pack listed in the manifest exists and matches its size + sha256;
 *  2. every module under src/ parses as an ES module (`node --check`);
 *  3. every relative import resolves and every named import is exported;
 *  4. no forbidden implicit game globals leak back in;
 *  5. static `Eden.geo/mesh/instances` and `getPack` references exist in packs.
 *
 * Run: npm run verify
 */
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative, resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'src');
const packDir = join(root, 'public', 'assets', 'packs');
let failures = 0;
const fail = (message) => { failures++; console.error(`✗ ${message}`); };
const ok = (message) => console.log(`✓ ${message}`);

async function walk(dir, extension) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full, extension)));
    else if (entry.name.endsWith(extension)) out.push(full);
  }
  return out;
}

/* ---- 1. packs ---------------------------------------------------------- */

const manifestPath = join(packDir, 'manifest.json');
if (!existsSync(manifestPath)) {
  fail('public/assets/packs/manifest.json is missing (run npm run assets:manifest)');
} else {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  for (const pack of manifest.packs) {
    const file = join(packDir, pack.file);
    if (!existsSync(file)) { fail(`pack file missing: ${pack.file}`); continue; }
    const bytes = await readFile(file);
    const info = await stat(file);
    if (info.size !== pack.bytes) fail(`${pack.file}: size ${info.size} != manifest ${pack.bytes}`);
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (hash !== pack.sha256) fail(`${pack.file}: sha256 mismatch`);
    if (bytes.readUInt32LE(0) !== pack.headerBytes) fail(`${pack.file}: header length mismatch`);
  }
  ok(`packs: ${manifest.packs.length} files match manifest`);
}

/* ---- 2. syntax + imports ---------------------------------------------- */

const files = (await walk(srcDir, '.js')).sort();
const sources = new Map();
for (const file of files) {
  const text = await readFile(file, 'utf8');
  sources.set(file, text);
  const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (check.status !== 0) fail(`${relative(root, file)}: ${check.stderr.trim().split('\n')[0]}`);
}

function exportedNames(text) {
  const names = new Set(['default']);
  for (const match of text.matchAll(/export\s+(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  for (const match of text.matchAll(/export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  for (const match of text.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const part of match[1].split(',')) {
      const piece = part.trim();
      if (!piece) continue;
      const alias = piece.includes(' as ') ? piece.split(' as ').pop().trim() : piece;
      names.add(alias);
    }
  }
  return names;
}

for (const [file, text] of sources) {
  const importPattern = /import\s+(?:([^'";]+?)\s+from\s+)?['"]([^'"]+)['"]/g;
  for (const match of text.matchAll(importPattern)) {
    const clause = (match[1] || '').trim();
    const specifier = match[2];
    if (!specifier.startsWith('.')) continue;
    const target = resolve(dirname(file), specifier);
    if (!existsSync(target)) { fail(`${relative(root, file)}: unresolved import "${specifier}"`); continue; }
    const targetText = sources.get(target);
    if (!targetText) continue; // non-JS or outside src
    const available = exportedNames(targetText);
    const braces = clause.match(/\{([^}]+)\}/);
    if (!braces) continue;
    for (const part of braces[1].split(',')) {
      const piece = part.trim();
      if (!piece) continue;
      const imported = piece.split(' as ')[0].trim();
      if (imported && !imported.startsWith('*') && !available.has(imported)) {
        fail(`${relative(root, file)}: "${imported}" is not exported by ${specifier}`);
      }
    }
  }
}
ok(`modules: ${files.length} files parse; imports resolved`);

/* ---- 3. forbidden implicit globals ------------------------------------ */

const banned = [
  /\bwindow\.sim\b/,
  /\bwindow\.EDEN_DATA\b/,
  /\bwindow\.GARAGE\b/,
  /\bwindow\.FLEET\b/,
  /\bwindow\.PACKS\b/,
  /\bwindow\.Eden\b/,
  /\bwindow\.create[A-Z]/,
  /\bwindow\.ARC/,
  /\bwindow\.bioSpots\b/,
  /\bglobalThis\.bioSpots\b/,
];
for (const [file, text] of sources) {
  if (relative(root, file) === join('src', 'main.js')) continue; // ?test debug bridge is documented
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const pattern of banned) {
    if (pattern.test(code)) fail(`${relative(root, file)}: forbidden global ${pattern}`);
  }
}
ok('no implicit game globals outside src/main.js');

/* ---- 4. asset references ---------------------------------------------- */

const inventory = new Map();
if (existsSync(manifestPath)) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  for (const pack of manifest.packs) inventory.set(pack.name, new Set(pack.meshes.map((m) => m.name)));
}
const packPattern = /getPack\(\s*['"]([a-z0-9_-]+)['"]\s*\)/g;
const meshPattern = /Eden\.(?:geo|mesh|instances)\(\s*['"]([a-z0-9_-]+)['"]\s*,\s*['"]([^'"]+)['"]/g;
for (const [file, text] of sources) {
  for (const match of text.matchAll(packPattern)) {
    if (!inventory.has(match[1])) fail(`${relative(root, file)}: getPack("${match[1]}") has no pack`);
  }
  for (const match of text.matchAll(meshPattern)) {
    const [, pack, mesh] = match;
    const meshes = inventory.get(pack);
    if (!meshes) fail(`${relative(root, file)}: Eden reference to unknown pack "${pack}"`);
    else if (!meshes.has(mesh) && !meshes.has(`${pack}/${mesh}`)) {
      fail(`${relative(root, file)}: mesh "${mesh}" not found in pack "${pack}"`);
    }
  }
}
ok('static asset references resolve against the pack manifest');

/* ----------------------------------------------------------------------- */

if (failures) {
  console.error(`\n${failures} verification failure(s)`);
  process.exit(1);
}
console.log('\nAll checks passed.');
