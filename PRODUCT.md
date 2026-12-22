# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Static ES modules with no bundler, build step or runtime dependencies. `index.html` loads vendored Three.js r160 UMD and `src/main.js`; the local static server is `npm run dev`.

## Users

A single player in a desktop/ laptop browser, driving in a rain-slick procedural SHUTO / EDENFALL city and checking fleet, economy, mission, profile and save state between runs. Mobile touch controls exist for the same game loop, and keyboard/mouse is the primary input.

## Product Purpose

Self Driving Academy (SHUTO / EDENFALL) is a local, deterministic 3D driving and taxi-service game about teaching a city how to drive. The player drives any existing car or taxi (`AUTO`, `MANUAL` or `LEARNING`), taxis serve rides that produce simulated revenue, ratings, incidents and company outcomes, and eligible demonstrations shape a shared city driving profile. The overlay's job is to keep the road visible and make every live signal, panel action and real value readable at a glance.

## Positioning

Real simulation facts and authoritative read models over presentation: deterministic 120 Hz simulation, loss-free XP, versioned local saves, one shared city driving profile and an inspectable fleet/economy stack. The interface presents those real models honestly, including explicit `no data`, `UNAVAILABLE`, closed refusal codes and zero fabricated values.

## Operating Context

- Run locally via `npm run dev` (`?test` exposes `window.sim` debug handles for automation).
- Fixed 120 Hz simulation; panels refresh at most 10 Hz while open and do zero reads/renders while closed.
- Browser storage (IndexedDB) for persistence, settings, profiles and checkpoints; `.sdasave` files for explicit save/load export and import.
- Target product and subsystem rules live in `Docs/PRODUCT.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md` and the domain documents under `Docs/`.

## Capabilities and Constraints

- The game must reach a visible first frame; the boot overlay fades and `sim.data().frames` increments.
- `src/main.js` is the single composition root; cross-domain state lives only in `src/core/runtime.js`; no implicit globals outside the `?test` bridge.
- Overlay surfaces include the canvas driving HUD, PIT LANE pause menu, native panel trigger dock, timing-tower dialogs for Fleet/Rides, KPI history, City dashboard, Company, Missions, Learning & profile, Settings, save/load and profile transfer, plus live economy, consequence and destruction feedback HUDs.
- Live HUD status must stay in corners/instrument zones; persistent text must not be dumped across the top centre.
- Every existing action, real read-model value, DOM id, accessibility link, focus-trap/Escape restoration contract, zero-global-listener invariant and test/probe contract is preserved.
- XP and player level never decrease; all copy stays free of XP-loss or penalty wording.
- No external runtime dependencies, no new renderer and no invented data.

## Brand Commitments

SHUTO / EDENFALL is the established game and art-direction identity. The overlay direction chosen for this redesign is the **Pit-Wall Timing Tower**: carbon-black/deep blue-slate instrument surfaces, sector LED colours reserved for real state, condensed labels paired with tabular numerals and authored stroke icons. The visual system is recorded in `DESIGN.md` and `.impeccable/design.json`.

## Evidence on Hand

- Runnable game code under `src/`, `vendor/three.min.js`, `public/assets/packs/` (10 packed Blender libraries) and self-hosted fonts under `public/fonts/`.
- Domain read models, pure simulation modules and contract tests under `tests/` (1,138 passing tests at this record), browser probes under `tools/probe-*.mjs`, and a headless smoke screenshot at `artifacts/smoke.png`.
- Target product documentation under `Docs/PRODUCT.md`, `Docs/AUTOPILOT.md`, `Docs/LEARNING.md`, `Docs/TAXI.md`, `Docs/ECONOMY.md`, `Docs/MISSIONS.md` and `Docs/PERSISTENCE.md`.
- Before/after reference captures under `.impeccable/review/`.

## Product Principles

1. **Real facts, never invented values.** Missing data remains explicitly unavailable; tests and UI read the same authoritative models.
2. **Progress never punishes by subtraction.** XP and level never decrease; failures are consequences, not penalties.
3. **The road comes first.** Persistent HUD chrome stays compact and in the corners; panels open only for protected-focus tasks.
4. **One deterministic, inspectable system.** Fixed-step simulation, seeded generation, closed refusal codes and local versioned persistence.
5. **Preserve every contract through redesign.** Visual replacement may not remove actions, accessibility semantics, hotkeys or zero-read/zero-listener invariants.

## Accessibility & Inclusion

Dialogs use `role="dialog"`, `aria-modal="true"`, `aria-labelledby`/`aria-describedby`, native `type="button"` controls, host focus entry/trap/Escape restoration, live `role="status"` regions and visible focus rings. Decorative icons are `aria-hidden="true"` and `focusable="false"`. Content remains readable with reduced motion honoured, and long technical detail stays in the accessibility tree when visually condensed.
