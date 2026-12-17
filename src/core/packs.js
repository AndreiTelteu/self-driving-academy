/**
 * Asset pack loader.
 *
 * Every 3D asset ships as one binary "pack": a 4-byte little-endian JSON header
 * length, a UTF-8 JSON index, then tightly packed typed arrays. See
 * `Docs/DATA_FORMATS.md`. Packs are fetched from `public/assets/packs/` and kept
 * as `Uint8Array`s; decoders (`core/geometry.js`, `world/fleet.js`,
 * `world/car.js`, `world/biome.js`) view the same bytes without copies.
 *
 * Contract:
 *   await loadPacks({ onProgress })     // once, before any factory that needs geometry
 *   getPack('garage')                   // Uint8Array, throws with a useful message
 *   packIndex()                         // parsed manifest (names, meshes, counts)
 */

/** Pack names in load order. Keep in sync with `tools/build-pack-manifest.mjs`. */
export const PACK_NAMES = [
  'garage',
  'fleet',
  'biome',
  'arcology',
  'population',
  'tidal',
  'wyrm',
  'props',
  'driver',
  'train',
];

const PACKS = new Map();
let manifest = null;
let loading = null;

const MANIFEST_FILE = 'manifest.json';
const PACK_DIR = new URL('../../public/assets/packs/', import.meta.url);

async function fetchJSON(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to fetch ${url}: HTTP ${response.status}`);
  return response.json();
}

/**
 * Fetch every pack in parallel and report cumulative progress.
 * Safe to call more than once; the in-flight promise is reused.
 *
 * @param {{ onProgress?: (loaded: number, total: number, pack: string) => void }} [options]
 * @returns {Promise<Map<string, Uint8Array>>}
 */
export function loadPacks(options = {}) {
  if (loading) return loading;
  const { onProgress } = options;

  loading = (async () => {
    manifest = await fetchJSON(new URL(MANIFEST_FILE, PACK_DIR));
    const entries = manifest.packs ?? [];
    const total = entries.reduce((sum, entry) => sum + (entry.bytes || 0), 0);
    let loaded = 0;

    await Promise.all(
      entries.map(async (entry) => {
        if (!PACK_NAMES.includes(entry.name)) {
          console.warn(`[packs] manifest contains unknown pack "${entry.name}"`);
        }
        const url = new URL(entry.file, PACK_DIR);
        const response = await fetch(url);
        if (!response.ok) {
          throw new Error(`Failed to fetch pack "${entry.name}" (${url}): HTTP ${response.status}`);
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        PACKS.set(entry.name, bytes);
        loaded += bytes.byteLength;
        onProgress?.(loaded, total, entry.name);
      }),
    );

    for (const name of PACK_NAMES) {
      if (!PACKS.has(name)) throw new Error(`Pack manifest is missing "${name}"`);
    }
    return PACKS;
  })();

  return loading;
}

/**
 * @param {string} name
 * @returns {Uint8Array}
 */
export function getPack(name) {
  const bytes = PACKS.get(name);
  if (!bytes) {
    throw new Error(
      `Pack "${name}" is not loaded. Await loadPacks() before building the scene.`,
    );
  }
  return bytes;
}

/** @param {string} name */
export function hasPack(name) {
  return PACKS.has(name);
}

/** Parsed manifest: pack names, byte sizes, mesh inventories. */
export function packIndex() {
  if (!manifest) throw new Error('Pack manifest is not loaded yet');
  return manifest;
}
