# Module conventions

These rules exist so an agent can change one file without reading the whole
game. Follow them in every file under `src/`.

## 1. One file = one domain capability

- File names are nouns: `driver.js`, `traffic.js`, `optics.js`.
- A file exports factory functions named `createX(...)`. The factory returns an
  object with `update(...)` when the scene needs per-frame work.
- Never export singletons created at import time (except immutable constants
  and the `Eden` geometry helper). Construction order belongs to `src/main.js`.
- Do not use `window.createX`, `window.sim`, `window.ARC*` or other implicit
  globals. Cross-domain state lives only in `src/core/runtime.js`.

## 2. Imports are the dependency graph

- Three.js: `import { THREE } from '../core/three.js';` (adjust the path).
- Asset bytes: `import { getPack } from '../core/packs.js';` then
  `getPack('garage')`. Decode in the owning module, cache locally.
- Shared geometry/material transport: `import { Eden } from '../core/geometry.js';`
- Cross-domain city plots: `import { runtime } from '../core/runtime.js';`
- No circular imports. If two modules need each other, move the shared value to
  `core/runtime.js` or pass it as a factory argument.

## 3. Preserve behaviour byte-for-byte

When porting a file from the original single-page build:

- Keep the algorithmic body untouched. Remove only the wrapper/global plumbing.
- Keep existing comments and add a short header explaining responsibility.
- Keep numeric constants and shader source strings exactly as they are.
- `const T = THREE` is allowed and preferred inside a module for readability.
- Update `Docs/CODE_MAP.md` (via `npm run docs:map`) when you add a file,
  export, or dependency.
- Update `Docs/ASSETS.md` / the manifest (`npm run assets:manifest`) when you
  add or rename a pack, mesh or style.

## 4. Browser globals are fine

`localStorage`, `AudioContext`, `AudioWorkletNode`, `location`,
`devicePixelRatio`, `matchMedia`, `performance`, `requestAnimationFrame`,
`navigator`, `document` and `fetch` are all legitimate. `window.sim` and
`window.EDEN_DATA` are not.

## 5. Verification

Every module must pass `node --check <file>`, and `npm run verify` must report
zero unresolved imports/exports, matching pack hashes and no banned globals.
Runtime smoke test: `npm run dev` and open `http://localhost:5173/?test` — the
loading overlay must disappear and `window.sim.data()` must report frames
increasing without shader/console errors. `npm run test:smoke` automates this
in headless Chrome and writes `artifacts/smoke.png` (`?gl` forces the WebGL2
post path instead of WebGPU).
