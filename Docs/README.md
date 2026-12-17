# Documentația SHUTO / EDENFALL

Acest folder conține documentația proiectului curent. Codul vechi Self Driving
Academy (Babylon.js / TypeScript / Vite / Rapier / PBI) a fost eliminat din
repository; documentele istorice rămase în acest folder sunt marcate mai jos și
nu mai descriu aplicația curentă.

## Ce este proiectul acum

**SHUTO / EDENFALL** este o scenă procedurală de stradă și curse în browser,
construită cu **Three.js r160** și **JavaScript ES modules**. Nu există bundler,
build step, TypeScript sau dependențe npm: `index.html` încarcă `vendor/three.min.js`
(UMD) și apoi `src/main.js` ca modul. Node 20+ este necesar doar pentru serverul
static local și pentru tool-urile din `tools/`.

- **Lume**: oraș procedural pe grilă de 120 m (intersecții la multipli de 120),
  în limitele ±600 m; două arhologii (Senbon, Suiren), canal și cascade, grădini
  adaptive, trafic instanțiat, pietoni și agenți, tren Aoba Line, dragonul Kōryū.
- **Vehicule**: două mașini jucător — **Akari R** și **Kai GT** — cu fizică
  proprie pe pas fix de **120 Hz** (model bicycle dinamic, cutie dual-clutch,
  forțe de anvelopă saturate, coliziune cu trei discuri, masă suspendată).
- **Gameplay**: free drive, 4 rute de sprint (`Neon Sprint`, `Tower Run`,
  `Outer Loop`, `Shio Circuit`), 3 rivali AI, demo showrun cu autopilot, city
  flight cinematic, photo studio cu export PNG, hartă/atlas cu fast travel.
- **Randare**: WebGL2 obligatoriu (buffere float), pipeline HDR cu post-proces
  GLSL propriu și lanț post-proces **WebGPU opțional** (cu fallback automat la
  WebGL2), reflexie plană pe carosabil ud, probe cubemap pentru reflexii, umbre
  cu frustum unic „texel-snapped”, ploaie/stropi/urme de frânare, ceață și sky
  dome procedurale.
- **Asseturi**: 10 pack-uri binare `.bin` în `public/assets/packs/` cu 192 de
  mesh-uri, ~524k vertecși, 13.9 MB; texturile, plăcuțele, cadranele și tot
  sunetul (AudioWorklet) sunt procedurale. Nu există fișiere imagine sau audio.

## Pornire rapidă

```bash
npm run dev            # server static → http://localhost:5173
npm run verify         # pack-uri, sintaxă, importuri/exporturi, globals, referințe asset
npm run docs:map       # regenerează Docs/CODE_MAP.md din graful de module
npm run assets:manifest # regenerează public/assets/packs/manifest.json
npm run test:smoke     # Chrome headless: primul frame + race/pause/map/photo → artifacts/smoke.png
```

Deschide `http://localhost:5173/?test` pentru build-ul automatizabil: expune
`window.sim` (`sim.data()`, `sim.layers`, `sim.scene`, …). `?gl` forțează calea
WebGL2, ocolind post-procesul WebGPU.

## Controale

| Tastă | Acțiune |
| --- | --- |
| `W A S D` / săgeți | Condus (ține `S` pentru marșarier) |
| `Space` | Frână de mână / drift |
| `Shift` | Privire înapoi |
| `C` | Schimbă camera (Chase, Low chase, Bonnet, Cockpit, Wide, Driver cam) |
| `R` / `Enter` | Pornește cursa pe ruta curentă |
| `Q` | Următoarea rută |
| `Y` | Showrun / autopilot |
| `J` | City flight cinematic |
| `I` | Photo studio (`U` salvează PNG, `Esc`/`I` iese) |
| `Tab` | Atlas / harta districtului (fast travel) |
| `X` | Free drive |
| `L` / `T` / `G` / `V` | Sky / vreme / mașină / culoare |
| `H` / `M` / `F3` / `F` | HUD / mute / FPS / fullscreen |
| `B` | Recover / întoarcere pe șosea |
| `Esc` / `P` | Pauză și meniul Pit Lane |
| `Home` | Înapoi la poarta de start (reset zona inicială) |

Gamepad-ul și controalele touch (pe pointer coarse) sunt mapate pe același set
de taste/axe.

## Arhitectură pe scurt

- `index.html` este shell-ul DOM: canvas `#gl` (WebGL), `#gpu` (WebGPU preview),
  `#hud` (2D), touch controls, meniul `#pause`, `#studio`, overlay-ul `#loading`.
- `src/main.js` este **singurul composition root**: ordinea de construcție a
  lumii, bucla de frame, input-ul, camerele și API-ul `sim`. Modulele exportă
  fabrici (`createX`) și nu se construiesc la import.
- `src/core/` — granița Three.js (`three.js`), încărcarea pack-urilor (`packs.js`),
  starea cross-domain (`runtime.js`), decodorul de geometrie (`geometry.js`),
  suprafața de eroare la boot (`crash.js`).
- `src/render/` — `surface.js` (carosabil ud + reflexie plană + cer), `optics.js`
  (HDR + post stack GLSL/WebGPU), `sun.js` (umbre).
- `src/sim/` — `driver.js` (fizica mașinii), `race.js` (rute, porți, AI rival,
  timpi), `autopilot.js` (pure pursuit pentru demo).
- `src/world/` — `city`, `arcology`, `tidal`, `biome`, `streets`, `train`,
  `props`, `population`, `wyrm`, `traffic`/`fleet`, `car`.
- `src/fx/` — `sound.js` (sinteză AudioWorklet), `effects.js` (ploaie, stropi,
  urme de cauciuc).
- `src/ui/` — `hud.js` (instruments, meniu, rezultate), `atlas.js` (hartă),
  `photo.js` (studio), `styles.css`.

Ordinea de construcție a lumii este critică:
`renderer/optics → surface → city → arcology → tidal → biome → streets → train →
props → population → wyrm → traffic → race`. `city` publică în `runtime.city`
atlasul și parcelele; `arcology` și `tidal` adaugă puncte plantabile; `biome`
le consumă. Detalii complete în [ARCHITECTURE.md](ARCHITECTURE.md).

Bucla de frame:

```
input() / studio.tick()
advance(dt)      vreme + pas fix 120 Hz (fizică, cursă, trafic)
sync(dt)         interpolare previous→state, mașină, cameră, straturi, AI, efecte
takeProbe()      fețe cubemap pentru reflexii (1/2 fețe pe frame)
lighting.aim()   frustum umbre centrat pe cameră
surface.render() carosabil + reflexie plană
lighting.bind()  leagă shadow map-ul în shadere
rearView()       oglinzi retrovizoare (cabină)
optics.render()  HDR + post-proces (WebGL2 sau WebGPU)
hud.draw()       HUD 2D
```

## Harta documentației curente

| Document | Conținut |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Arhitectura completă: boot, module, buclă, randare, simulare, UI, API, performanță |
| [DATA_FORMATS.md](DATA_FORMATS.md) | Formatul binar al pack-urilor, schema manifest și decodoarele |
| [ASSETS.md](ASSETS.md) | Inventarul asseturilor, pack-uri, asseturi procedurale, reguli |
| [MODULE_CONVENTIONS.md](MODULE_CONVENTIONS.md) | Convenții pentru module și verificare |
| [CODE_MAP.md](CODE_MAP.md) | Harta generată a modulelor (importuri/exporturi) — nu se editează manual |
| [../README.md](../README.md) | README-ul proiectului (engleză): rulare, controale, layout |
| [../AGENTS.md](../AGENTS.md) | Manualul de operare pentru agenți |
| [../THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) | Licențe (Three.js MIT) și provenance |

## Documente istorice (neactualizate — candidate pentru ștergere)

Restul fișierelor din `Docs/` provin din proiectul anterior **Self Driving
Academy** (Babylon.js, TypeScript, Vite, Rapier, WebGPU/WebGL2 backend, PBI-uri,
learning, economie, salvare etc.) și **nu mai sunt valabile** pentru codul curent.
Nu sunt referite de codul sau tool-urile curente:

- `01-produs-si-scope.md` … `32-companie-profit-si-evolutie.md` (32 documente
  de plan vechi);
- ~140 de documente de contract/modul vechi (ex. `game-shell.md`, `live-*.md`,
  `vehicle-*.md`, `learning-*.md`, `profile-*.md`, `*policy*.md`);
- `GAME_DESIGN.md` (planul Babylon.js), `driving-parameters.json`,
  `performance-budgets.json`;
- `Archive/` (planul inițial), `manual/` (manualul vechi);
- `Evidence/` — dovezi istorice: ~45.000 de fișiere, ~3.5 GB.

Vezi lista detaliată și recomandările de curățare în răspunsul final / în
istoricul Git.
