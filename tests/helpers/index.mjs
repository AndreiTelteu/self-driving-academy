/**
 * Reusable deterministic test helpers.
 *
 * Import from a test file with:
 *   import { createFixture, createRng, runTicks } from './helpers/index.mjs';
 *
 * Everything here is synchronous, scene-free and free of DOM, browser,
 * network, wall clock and unseeded randomness.
 */
export * from './assert.mjs';
export * from './canonical.mjs';
export * from './fixture.mjs';
export * from './random.mjs';
export * from './tick.mjs';
