/**
 * Boundary to the vendored Three.js build.
 *
 * `vendor/three.min.js` is the official r160 UMD bundle and must run before
 * any ES module in this project. It attaches the library to `globalThis`.
 * Everything else imports THREE from here, so the vendor boundary is explicit
 * and easy to swap for an ESM build later.
 */
const THREE = globalThis.THREE;

if (!THREE) {
  throw new Error(
    'Three.js is missing. Load /vendor/three.min.js before /src/main.js.',
  );
}

if (String(THREE.REVISION) !== '160') {
  console.warn(`[three] expected revision 160, got ${THREE.REVISION}`);
}

export { THREE };
export default THREE;
