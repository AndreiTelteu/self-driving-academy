# SHUTO / EDENFALL — local edition

A complete, offline copy of the SHUTO / EDENFALL browser scene: a procedural
night-drive through the Kōsei river basin, built with Three.js. This edition keeps
every mesh, shader and behaviour from the original page, but splits the giant
single-file build into an explicit, agent-friendly ES-module repo.

## Run it

Requires Node 20+ (only to serve files; there are no npm dependencies).

```bash
npm run dev
# → http://localhost:5173
```

Press **Enter** to race, **X** for free drive, or **J** for the cinematic tour.

## What's inside

- **One procedural city** on a 120 m grid: retail streets, two arcology towers,
  canals, waterfalls, rain gardens, a monorail and the Kōryū rain serpent.
- **Two drivable cars** (Akari R, Kai GT) with a 120 Hz physics model, wet-road
  grip, drift scoring and cockpit/chase/bonnet/driver cameras.
- **Life**: 24 taxis + 40 civilians as authoritative live fleet actors rendered
  through the existing 15-batch instanced LOD adapter (with an optional opt-in
  ambient fallback), separate race rivals, pedestrians and service agents,
  birds, butterflies and a moving dragon.
- **Atmosphere**: dynamic weather, planar wet reflections, HDR post stack,
  volumetric rain and tyre spray.
- **Audio**: fully procedural engine, road, rain and biome sound (AudioWorklet).
- **UI**: instruments, pit-lane menu, north-up district map, photo studio with
  PNG export, the accessible persisted Settings dialog (`O`), and the
  accessible Learning & profile dialog (`F2`: real explanations, immutable
  profile history, restore/new/style reset, confirmed `MANUAL_TUNING` sliders
  and transient truthfulness-checked notifications).

## Controls

| Key | Action |
| --- | --- |
| `W A S D` / arrows | Drive |
| `Space` | Handbrake / drift |
| `Shift` | Look back |
| `C` | Camera mode |
| `R` / `Enter` | Race |
| `Y` | Demo autopilot |
| `J` | Cinematic tour |
| `I` | Photo studio |
| `Tab` | District map |
| `L` / `T` / `G` / `V` / `Q` | Light, weather, vehicle, colour, route |
| `H` / `M` / `F3` / `F` | HUD, mute, FPS, fullscreen |
| `B` | Recover / reset |
| `X` | Free drive |
| `Esc` / `P` | Pause |
| `O` | Settings dialog (persisted preferences + remappable mode actions) |
| `F2` | Learning & profile dialog (explanations, history, restore/new/reset, MANUAL_TUNING sliders) |
| `E` / `U` / `Z` | Take manual control / request learning / return to auto (remappable; `LEAVE_LEARNING` starts unbound) |

Touch controls appear automatically on coarse-pointer devices.

## Repository layout

```
index.html               DOM shell
vendor/three.min.js      Three.js r160 (MIT)
public/assets/packs/     10 binary Blender packs + manifest
src/core/                Three boundary, packs, runtime registry, Eden geometry, settings
src/render/              wet surface, HDR optics, sun study
src/sim/                 vehicle physics, race, autopilot, control modes, traffic presentation planner
src/world/               city, streets, architecture, nature, cars, traffic, actor traffic adapter
src/fx/                  audio, rain, spray, skid trails
src/ui/                  HUD, map, photo studio, accessible panels, settings and learning/profile dialogs
tools/                   dev server, manifest, code map, verify, browser probes
Docs/                    architecture, data formats, assets + target design docs
AGENTS.md                the agent operating manual — start there
```

The design goal is that an agent can open one domain file, see its imports and
header contract, and change it without loading the whole 10 MB page into
context. Cross-domain state is deliberately tiny (`src/core/runtime.js`); assets
are described by `public/assets/packs/manifest.json`.

## Verification

```bash
npm run verify       # packs, syntax, imports/exports, globals, asset refs
npm run docs:map     # regenerate the module map
npm run test:smoke   # headless Chrome: first frame + race/pause/map/photo
npm test             # deterministic Node domain/panel tests
node tools/probe-settings.mjs  # headless Chrome: settings remap + reload
node tools/probe-learning-ui.mjs  # headless Chrome: learning explanations/notifications/sliders/restore
node tools/probe-fleet-actors.mjs  # headless Chrome: live 24+40 fleet actors
node tools/probe-traffic-adapter.mjs  # headless Chrome: actor->instanced traffic adapter, low quality, race rivals
```

The smoke test writes `artifacts/smoke.png`.

## Documentation

The full index is in [Docs/README.md](Docs/README.md). Current base docs cover
architecture, data formats, assets, conventions and the generated module map.
Target design docs (product, roadmap, missions, persistence, learning,
parameters, profiles, telemetry, autopilot, traffic, taxi, fleet, economy)
describe the desired final state with `Implemented in base`, `Partial` and
`Planned` status markers; `proposed:` paths do not exist yet. The delivery
backlog and dependencies are in [PBI/README.md](PBI/README.md) and the board
rules are in [PBI/AGENTS.md](PBI/AGENTS.md).

## Credits

Original scene, art direction and geometry: **SHUTO / EDENFALL**. Three.js r160
is MIT licensed. This repository reorganises the original page and decompresses
its embedded geometry packs; the 3D content is unchanged.
