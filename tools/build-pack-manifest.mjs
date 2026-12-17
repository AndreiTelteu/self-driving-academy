#!/usr/bin/env node
/**
 * Build public/assets/packs/manifest.json from the binary packs.
 *
 * The manifest is the machine-readable asset inventory agents read first. It
 * is derived data: never hand-edit it, re-run this script after replacing a
 * pack. Run: `npm run assets:manifest`.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const packDir = join(here, '..', 'public', 'assets', 'packs');

const round = (n) => Math.round(n * 100) / 100;

function parseHeader(bytes) {
  const headerBytes = bytes.readUInt32LE(0);
  const json = JSON.parse(bytes.subarray(4, 4 + headerBytes).toString('utf8'));
  return { headerBytes, json };
}

function summarizeGeneric(json) {
  const names = Object.keys(json);
  let vertices = 0;
  let triangles = 0;
  const meshes = names.map((name) => {
    const [offset, n, ni, lo, size] = json[name];
    vertices += n;
    triangles += ni / 3;
    return {
      name,
      offset,
      vertices: n,
      triangles: ni / 3,
      materials: json[name][5]?.length ?? 0,
      bounds: { min: lo.map(round), size: size.map(round) },
    };
  });
  return { meshes, vertices, triangles, names };
}

function summarizeBiome(json) {
  let vertices = 0;
  let triangles = 0;
  const meshes = json.map(([name, count, indices]) => {
    vertices += count;
    triangles += indices / 3;
    return { name, vertices: count, triangles: indices / 3 };
  });
  return { meshes, vertices, triangles, names: meshes.map((m) => m.name), atlas: { width: 1024, height: 1024, bytes: 2 * 1024 * 1024 } };
}

function summarizeGarage(json) {
  const kinds = { A: {}, B: {}, W: {} };
  let vertices = 0;
  let triangles = 0;
  for (const [kind, key, n, ni] of json.parts) {
    kinds[kind][key] = { vertices: n, triangles: ni / 3 };
    vertices += n;
    triangles += ni / 3;
  }
  const meshes = Object.entries(kinds).flatMap(([kind, parts]) =>
    Object.entries(parts).map(([name, counts]) => ({ name: `${kind}/${name}`, kind, part: name, ...counts })),
  );
  return {
    meshes,
    vertices,
    triangles,
    names: Object.keys(kinds.A),
    styles: Object.fromEntries(
      Object.entries(json.styles).map(([key, [hex, metalness, roughness, emissive]]) => [
        key,
        { color: `#${hex}`, metalness, roughness, emissive },
      ]),
    ),
    wheels: json.wheels.length,
  };
}

function summarizeFleet(json) {
  const lodCount = 3;
  let vertices = 0;
  let triangles = 0;
  const groups = {};
  for (const [design, lod, style, n, ni] of json.parts) {
    const key = `design${design}/lod${lod}`;
    groups[key] ??= { name: key, design, lod, parts: 0, vertices: 0, triangles: 0 };
    groups[key].parts += 1;
    groups[key].vertices += n;
    groups[key].triangles += ni / 3;
    vertices += n;
    triangles += ni / 3;
  }
  return {
    meshes: Object.values(groups),
    vertices,
    triangles,
    names: Object.keys(groups),
    designCount: json.designs.length,
    lods: lodCount,
    styles: Object.keys(json.styles),
    designs: json.designs,
  };
}

const schemaOf = (file) => file.replace(/\.bin$/, '');
const summarizers = {
  biome: summarizeBiome,
  garage: summarizeGarage,
  fleet: summarizeFleet,
};

const files = (await readdir(packDir)).filter((f) => f.endsWith('.bin')).sort();
const packs = [];
for (const file of files) {
  const name = schemaOf(file);
  const fileBytes = await readFile(join(packDir, file));
  const { headerBytes, json } = parseHeader(fileBytes);
  const schema = ['biome', 'garage', 'fleet'].includes(name) ? name : 'mesh';
  const summary = (summarizers[schema] ?? summarizeGeneric)(json);
  packs.push({
    name,
    file,
    schema,
    bytes: fileBytes.length,
    headerBytes,
    sha256: createHash('sha256').update(fileBytes).digest('hex'),
    meshCount: summary.meshes.length,
    vertices: summary.vertices,
    triangles: Math.round(summary.triangles),
    ...summary,
  });
}

packs.sort((a, b) => {
  const order = ['garage', 'fleet', 'biome', 'arcology', 'population', 'tidal', 'wyrm', 'props', 'driver', 'train'];
  return order.indexOf(a.name) - order.indexOf(b.name);
});

const manifest = {
  format: 'eden-pack-index/1',
  generatedBy: 'tools/build-pack-manifest.mjs',
  packs: packs.map((pack) => ({ ...pack, triangles: Math.round(pack.triangles) })),
};

await writeFile(join(packDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(
  `manifest.json: ${packs.length} packs, ${packs.reduce((n, p) => n + p.meshCount, 0)} meshes, ` +
    `${(packs.reduce((n, p) => n + p.vertices, 0) / 1e6).toFixed(2)}M vertices, ` +
    `${(packs.reduce((n, p) => n + p.bytes, 0) / 1e6).toFixed(2)} MB`,
);
