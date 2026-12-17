/**
 * Cross-domain runtime state.
 *
 * The original single-file build communicated through globals such as
 * `window.sim`, `window.ARCAtlas` and `window.bioSpots`. Agents chasing those
 * globals waste time. This module is the one sanctioned place for state that
 * genuinely spans domains. Keep it small:
 *
 *   - `sim`       the public API object assembled by `src/main.js`
 *   - `city`      atlas + plot collections produced by `world/city.js`
 *   - `bioSpots`  plantable cells published by `world/biome.js`
 *
 * Add a field here only when at least two domains need it. Prefer returning
 * values from factories and passing them as arguments.
 */

/** @type {{ sim: any, city: { atlas: any, gardens: any[], sites: any[], bioSpots: any[] }, skywellSources: any[] }} */
export const runtime = {
  sim: null,
  city: {
    atlas: null,
    gardens: [],
    sites: [],
    bioSpots: [],
  },
  // Wide ambient sources published by tidal.js and read by sound.js.
  skywellSources: [],
};
