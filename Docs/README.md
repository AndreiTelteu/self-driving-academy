# Documentația SHUTO / EDENFALL

Acest folder conține documentația proiectului curent. Baza actuală este
**SHUTO / EDENFALL**: o scenă procedurală de stradă și curse în browser,
construită cu **Three.js r160** și **JavaScript ES modules**. Nu există bundler,
build step, TypeScript sau dependențe npm: `index.html` încarcă
`vendor/three.min.js` (UMD) și apoi `src/main.js` ca modul. Node 20+ este necesar
doar pentru serverul static local și pentru tool-urile din `tools/`.

Documentele de design descriu **starea finală dorită**: ce există deja în baza
nouă și ce trebuie implementat peste ea. Fiecare capabilitate este marcată
`Status: Implemented in base`, `Status: Partial` sau `Status: Planned`; căile
propuse sunt marcate `proposed: src/...` și nu există încă în cod.

## Ce este implementat în bază

- **Lume**: oraș procedural pe grilă de 120 m (intersecții la multipli de 120),
  în limitele ±600 m; două arhologii (Senbon, Suiren), canal și cascade, grădini
  adaptive, trafic instanțiat, pietoni și agenți, tren Aoba Line, dragonul Kōryū.
- **Vehicule**: două mașini — **Akari R** și **Kai GT** — cu fizică proprie pe
  pas fix de **120 Hz** (model bicycle dinamic, cutie dual-clutch, forțe de
  anvelopă saturate, coliziune cu trei discuri, masă suspendată).
- **Gameplay**: free drive, 4 rute de sprint (`Neon Sprint`, `Tower Run`,
  `Outer Loop`, `Shio Circuit`), 3 rivali AI, demo showrun cu autopilot, city
  flight cinematic, photo studio cu export PNG, hartă/atlas cu fast travel.
- **Randare**: WebGL2 obligatoriu (buffere float), pipeline HDR cu post-proces
  GLSL propriu și lanț post-proces **WebGPU opțional** (cu fallback automat la
  WebGL2), reflexie plană pe carosabil ud, probe cubemap pentru reflexii, umbre
  cu frustum unic „texel-snapped”, ploaie/stropi/urme de frânare, ceață și sky
  dome procedurale.
- **Asseturi**: 10 pack-uri binare `.bin` în `public/assets/packs/` cu 192 de
  mesh-uri, 524.227 vertecși, 13.861.885 bytes (~13,9 MB); texturile,
  plăcuțele, cadranele și tot sunetul (AudioWorklet) sunt procedurale.
- **Persistență**: repository-ul local IndexedDB `self-driving-academy` (schema v2,
  writer unic prin Web Locks) păstrează setările versionate/`ControlPreferences`
  în store-ul `settings` (PBI 345, `src/core/settings.js`); lipsa rândului
  încarcă valorile implicite documentate cu `settingsSource: DEFAULTS`, resetul
  schimbă versiunea doar la diferențe reale, iar fallback-ul fără IndexedDB/Web
  Locks aplică doar în memorie și raportează explicit `applied not saved`.
  Timpii `best lap` ai rutelor de sprint rămân în `localStorage`
  (`shuto.sprint.v1.<routeIndex>`).

## Pornire rapidă

```bash
npm run dev             # server static → http://localhost:5173
npm run verify          # pack-uri, sintaxă, importuri/exporturi, globals, referințe asset
npm run docs:map        # regenerează Docs/CODE_MAP.md din graful de module
npm run assets:manifest # regenerează public/assets/packs/manifest.json
npm run test:smoke      # Chrome headless: primul frame + race/pause/map/photo → artifacts/smoke.png
npm test                # teste deterministe Node (domeniu + panouri)
node tools/probe-settings.mjs  # Chrome headless: remapare setări + reload
node tools/probe-learning-ui.mjs  # Chrome headless: explicații/notificări/slidere/restore learning
node tools/probe-release-v1.mjs  # Chrome headless: audit board/evidence + fluxuri V1 + bugete reale
node tools/probe-release-v2.mjs  # Chrome headless: audit board/evidence + catalog V2/contexte/provocări + compatibilitate V1 + bugete reale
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
| `Home` | Înapoi la poarta de start (reset zona inițială) |
| `O` | Dialogul Settings (preferințe persistate și remapare acțiuni de mod) |
| `F2` | Dialogul Learning & profile (explicații, istoric, restore/new/reset, slidere MANUAL_TUNING, notificări tranzitorii) |
| `E` / `U` / `Z` | Preluare manuală / cerere learning / revenire la auto (remapabile în Settings; `LEAVE_LEARNING` pornește nedefinit) |

Gamepad-ul și controalele touch (pe pointer coarse) sunt mapate pe același set
de taste/axe.

## Arhitectură pe scurt

- `index.html` este shell-ul DOM: canvas `#gl` (WebGL), `#gpu` (WebGPU preview),
  `#hud` (2D), touch controls, meniul `#pause`, `#studio`, overlay-ul `#loading`.
- `src/main.js` este **singurul composition root**: ordinea de construcție a
  lumii, bucla de frame, input-ul, camerele și API-ul `sim`. Modulele exportă
  fabrici (`createX`) și nu se construiesc la import.
- `src/core/` — granița Three.js (`three.js`), încărcarea pack-urilor (`packs.js`),
  starea cross-domain (`runtime.js`), repository-ul IndexedDB (`persistence.js`),
  modelul versionat de setări/`ControlPreferences` și remapare (`settings.js`),
  decodorul de geometrie (`geometry.js`), suprafața de eroare la boot (`crash.js`).
- `src/render/` — `surface.js` (carosabil ud + reflexie plană + cer), `optics.js`
  (HDR + post stack GLSL/WebGPU), `sun.js` (umbre).
- `src/sim/` — `driver.js` (fizica mașinii), `race.js` (rute, porți, AI rival,
  timpi), `autopilot.js` (pure pursuit pentru demo), `events.js` (event bus
  validat cu payload tipat + scheduler deterministic pe tick fix 120 Hz,
  loguri/cozi mărginite), `economy-clock.js` (PBI 322: ceas economic simulat
  deterministic la 120 Hz — zi de 1.200 s / 144.000 tick-uri, lună de 30 zile /
  4.320.000 tick-uri, tranziții de zi/lună închise, porți pauză/focus/
  visibilitate/offline/panou, epoch-uri de raportare care păstrează istoricul,
  reset complet explicit separat, serie nouă la schimbarea configurației și
  snapshot/restore verificat; modul pur neconectat încă la bucla live),
  `economy-tariff.js` (PBI 323: programe tarifare SDA versionate cu rotunjire
  fixed-point închisă, distanță din rute reale pe lane graph, quote înghețat la
  acceptare care nu se schimbă la detururi/așteptare/versiuni noi, respingerea
  civililor înainte de quote, taxa de serviciu versionată și snapshot/restore
  mărginit verificat; modul pur neconectat încă la bucla live),
  `economy-ledger.js` (PBI 323: ledger comercial de decontare pe quote-uri
  înghețate și curse terminale, idempotență `ride-settled:<rideId>`, încasare
  unică la `COMPLETED`, venit net zero cu refund explicit semnat pentru
  `FAILED`/`CANCELLED` fără pasager, doar taxa de serviciu pentru `CANCELLED`
  cu pasager, respingere civili, skip `SCENARIO_RESET`, duplicat fără scriere,
  ajustări semnate, registre FIFO mărginite, totaluri incrementale cu
  `historyScans: 0` și snapshot/restore verificat; modul pur neconectat încă la
  bucla live),
  `modes.js` (autoritate de control și moduri
  `AUTO`/`MANUAL`/`LEARNING`: șase tranziții, un singur scaun `PLAYER`,
  segmente deschise/închise pe același tick, acțiuni abstracte remapabile,
  porți de input și evenimente opționale `CONTROL_MODE_CHANGED`),
  `segments.js` (PBI 291: header-e de segment înghețate, ciclu de viață
  `OPEN`/`CLOSED`/`INCOMPLETE`, motive de închidere închise și deduplicare pe
  segment ID), `telemetry.js` (PBI 291: recorder columnar mărginit la 20 Hz cu
  politici explicite de overflow și snapshot/restore, filtru de artefacte cu
  prefix utilizabil/grade explicite și normalizare pe clase de vehicul;
  neconectat încă la bucla live), `opportunities.js` (PBI 292: registru pur
  mărginit de oportunități cu identitate stabilă și un singur rezultat per
  episod, denominatori cumulativi, ferestre monotone de eligibilitate/reacție,
  verificări conservative de observabilitate și read model înghețat
  unavailable-vs-zero; neconectat încă la bucla live), `evidence.js` (PBI 294:
  ledger pur mărginit de dovezi per cheie din oportunități eligibile și
  ferestre free-traffic, praguri de suficiență pentru estimatori, număr efectiv
  de episoade cu pliere pe cadre/corelații, stări de încredere
  `UNOBSERVED`/`WEAK`/`ZERO`/`OBSERVED`, calitate/incertitudine și contradicții
  explicite; nu creează job-uri/profiluri/versiuni și nu este încă legat la
  bucla live).
- `src/world/` — `city`, `arcology`, `tidal`, `biome`, `streets`, `train`,
  `props`, `population`, `wyrm`, `traffic`/`fleet`, `car`.
- `src/fx/` — `sound.js` (sinteză AudioWorklet), `effects.js` (ploaie, stropi,
  urme de cauciuc).
- `src/ui/` — `hud.js` (instruments, meniu, rezultate), `atlas.js` (hartă),
  `photo.js` (studio), `panels.js` (fundația dialogurilor accesibile read-only,
  10 Hz open-only, zero listener-e globale), `settings-panel.js` (dialogul nativ
  Settings pe hostul de panouri, intenții către serviciul de setări),
  `learning-panel.js` (PBI 346: dialogul accesibil Learning & profile cu
  explicații/istoric/restore/new/reset și slidere `MANUAL_TUNING` confirmate,
  vizualizarea notificărilor tranzitorii, proiecții pure și adaptoare router de
  activare/host de barieră; fluxul UI compus în `src/main.js` peste
  store/loop/controller în memorie, cu telemetria live/flota/persistența rămase
  planificate), `styles.css`.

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

## Harta documentației

### Documente canonice ale bazei actuale

| Document | Conținut |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Arhitectura completă: boot, module, buclă, randare, simulare, UI, API, performanță |
| [DATA_FORMATS.md](DATA_FORMATS.md) | Formatul binar al pack-urilor, schema manifest, decodoarele, formatul hărții semantice de autonomie, contractele de index spațial/context rutier, contractul zonelor/rutelor taxi, contractul cererilor de cursă, contractul dispecerului taxi, contractul FSM al ciclului de viață al cursei și contractul porților fizice pickup/dropoff |
| [ASSETS.md](ASSETS.md) | Inventarul asseturilor, pack-uri, asseturi procedurale, reguli |
| [MODULE_CONVENTIONS.md](MODULE_CONVENTIONS.md) | Convenții pentru module și verificare |
| [CODE_MAP.md](CODE_MAP.md) | Harta generată a modulelor (importuri/exporturi) — nu se editează manual |
| [RELEASE_V1.md](RELEASE_V1.md) | Verificarea finală V1 (PBI 358): audit board/evidence, comenzi și rezultate, matricea fluxurilor browser, bugete măsurate și limitări |
| [RELEASE_V2.md](RELEASE_V2.md) | Verificarea finală V2 (PBI 359): audit board/evidence V1+V2, comenzi și rezultate, fluxuri browser catalog 80 chei/contexte/provocări 27 șabloane, compatibilitate V1, acoperire 15/41 chei R, determinism, bugete măsurate și limitări |
| [../README.md](../README.md) | README-ul proiectului: rulare, controale, layout |
| [../AGENTS.md](../AGENTS.md) | Manualul de operare pentru agenți |
| [../THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) | Licențe (Three.js MIT) și provenance |

### Documente de produs și design țintă

Aceste documente sunt **sursa de adevăr pentru starea finală dorită**. Nu
descriu cod care nu există încă drept implementat: fiecare secțiune are marcaj
de status, iar căile propuse sunt `proposed:`.

| Document | Conținut |
| --- | --- |
| [PRODUCT.md](PRODUCT.md) | Viziune, piloni, decizii confirmate, bucla jucătorului, domeniu V1/V2/V3 și non-obiective |
| [ROADMAP.md](ROADMAP.md) | Baseline-ul implementat, status pe capabilități, module propuse, faze A–G, dependențe și porți de acceptare |
| [MISSIONS.md](MISSIONS.md) | Campanie în 8 etape + tutorial, schema misiunilor, evaluatori, recompense, XP, misiuni zilnice, provocări random, Chaos/distrugere |
| [PERSISTENCE.md](PERSISTENCE.md) | IndexedDB, autosave, checkpoint-uri, retenție/cotă, fișier `.sdasave`, checksum, import/export profil, migrare |
| [LEARNING.md](LEARNING.md) | Moduri AUTO/MANUAL/LEARNING, segmente eligibile, estimatori, dovezi/încredere, worker serial, bucla live, explicații/notificări |
| [PARAMETERS.md](PARAMETERS.md) | Constantele fizice actuale pentru Akari R/Kai GT și catalogul țintă al parametrilor de stil |
| [PROFILES.md](PROFILES.md) | Profiluri imuabile versionate, blend, pipeline, activare atomică în flotă, continuitate, restore/import |
| [TELEMETRY.md](TELEMETRY.md) | Mostre pe tick, oportunități, eligibilitate, filtre de artefacte, normalizare, stocare, telemetrie live, metrici |
| [AUTOPILOT.md](AUTOPILOT.md) | Stiva de autonomie: autoritate/moduri, context rutier, lane graph, rutare, behavior FSM, control, semafoare/STOP/yield, scheduling |
| [TRAFFIC.md](TRAFFIC.md) | Traficul instanțiat actual și modelul țintă de actori taxi/civil, reguli live de trafic, integrare cu autonomia |
| [TAXI.md](TAXI.md) | Cereri/curse taxi, dispecerizare, lifecycle, pickup/dropoff, ETA/progres, pasageri, preluare manuală, HUD/panouri |
| [FLEET.md](FLEET.md) | Registru flotă, ID-uri/clase deterministe, actori live, sănătate/reset, selecție și tranziția de la traficul instanțiat |
| [ECONOMY.md](ECONOMY.md) | Tarife/decontări, recenzii simulate, KPI-uri, ceas economic, ledger companie, profit/cash, nivel, achiziții și upgrade-uri |

Documentele istorice Babylon.js/TypeScript/PBI și dovezile vechi au fost
șterse din folder; istoricul rămâne în Git dacă este nevoie de recuperare.

## Backlog de implementare

Boardul de taskuri pentru starea finală descrisă aici este în
[PBI/README.md](../PBI/README.md), cu regulile de lucru în
[PBI/AGENTS.md](../PBI/AGENTS.md). Boardul curent începe la ID-ul 288; fazele
A–G și dependențele dintre PBI-uri urmează `ROADMAP.md`.
