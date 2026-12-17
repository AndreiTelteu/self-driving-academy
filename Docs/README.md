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

## Documente de design p?strate din versiunea anterioar?

Dup? cur??are au r?mas 92 documente din versiunea anterioar?
**Self Driving Academy**. Nu descriu implementarea curent? ?i nu sunt surs? de
adev?r pentru cod; sunt p?strate inten?ionat ca referin?? de design pentru
sistemele pe care vrem s? le dezvolt?m peste baza nou?:

- **misiuni ?i progres**: `01-produs-si-scope.md`, `13-misiuni-si-progres.md`,
  `23-misiuni-zilnice-si-experienta.md`, `28-provocari-random-si-revenire.md`,
  `19-roadmap-si-decizii.md`;
- **learning ?i profiluri**: `10-invatarea-stilului.md`, `11-catalog-parametri.md`,
  `12-profiluri-si-propagare.md`, `14-experimente-si-indicatori.md`,
  `learning-*.md`, `profile-*.md`, `*-estimator.md`, `candidate-validation.md`,
  `evidence-confidence.md`;
- **autopilot, trafic ?i reglement?ri**: `06-autonomie-si-trafic.md`,
  `autonomy-scenarios.md`, `behavior-*.md`, `control-authority.md`,
  `cruise-targets.md`, `following*.md`, `lane-*.md`, `lateral-controller.md`,
  `longitudinal-control.md`, `route-planner.md`, `road-context.md`,
  `signal-*.md`, `signals.md`, `stop-*.md`, `priority-rules.md`,
  `yield-policy.md`, `blocked-recovery.md`, `decision-explanation.md`,
  `simulation-scheduling.md`, `spatial-index.md`, `mode-controls.md`,
  `three-modes.md`;
- **taxi, livr?ri, flot? ?i economie**: `07-flota-si-curse.md`,
  `dispatcher.md`, `ride-*.md`, `pickup.md`, `dropoff.md`, `eta.md`,
  `fleet-*.md`, `live-*.md`, `manual-*.md`, `passenger-visual.md`,
  `takeover-continuity.md`, `22-kpi-economie-si-review-uri.md`,
  `32-companie-profit-si-evolutie.md`;
- **telemetrie, salvare ?i servicii**: `09-telemetrie-si-oportunitati.md`,
  `15-salvare-si-import-export.md`, `29-savefile-si-integritate.md`,
  `telemetry-*.md`, `metric-service.md`, `comfort-metrics.md`,
  `behavior-metrics.md`, `opportunity-ids.md`, `eligibility-windows.md`,
  `vehicle-normalization.md`.

Aceste fi?iere pot con?ine referin?e la Babylon.js, TypeScript, Rapier, Vite,
PBI-uri, module vechi (`src/...`) ?i linkuri c?tre dovezi ?terse. Trateaz?-le
ca input de produs/design, nu ca specifica?ie a codului actual; c?nd un sistem
este reimplementat pe baza nou?, documentul vechi trebuie rescris sau ?ters.

### Ce a fost ?ters

- documentele de engine/arhitectur?/UI/render/fizic?/performan?? ale versiunii
  Babylon.js (`02`, `03`, `04`, `05`, `08`, `16`, `17`, `18`, `20`, `21`,
  `24`, `25`, `27`, `30`, `31`, `GAME_DESIGN.md` ?i contractele vechi de
  implementare);
- `driving-parameters.json`, `performance-budgets.json`;
- `Archive/`, `manual/`;
- `Evidence/` ? 45.150 de fi?iere, ~3,5 GB de dovezi istorice.

Documentele canonice curente r?m?n cele ?ase din tabelul de mai sus. Restul
istoricului este disponibil ?n Git dac? apare nevoia s? recuper?m ceva.
