---
id: "300"
title: "Lane graph direcționat și route planner A*"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: []
owner: "orchestrator"
started_at: "2026-12-17T15:07:53.243Z"
completed_at: "2026-12-17T15:33:04.751Z"
---

# 300 Lane graph direcționat și route planner A*

## Obiectiv

Există un graf direcționat de benzi derivat din harta procedurală și un planner A* determinist cu costuri și cache versionat.

## Starea actuală și ce lipsește

- Construiește graful din grila de 120 m și datele semantice de hartă, cu noduri/muchii imuabile și vecinătăți valide.
- Implementează A* cu costuri, versiuni de graf/cost, blocaje, limite de expansiune și cache invalidat.
- Expune interogări pure pentru autopilot, taxi și debug; nu importă renderer/DOM.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- [Docs/ARCHITECTURE.md](../../Docs/ARCHITECTURE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- Niciuna.

## Criterii de acceptare

- [x] Pentru fiecare pereche de noduri accesibile, plannerul returnează un traseu valid sau un motiv închis pentru imposibilitate.
- [x] Costurile și departajarea sunt deterministe; cache-ul nu returnează trasee stale după schimbarea versiunii sau a blocajelor.
- [x] Numărul de expansiuni și memoria cache-ului sunt plafonate.
- [x] Graf și plannerul nu depind de Babylon/Three.js, DOM sau ceas.

## Verificare

- `npm test -- route-planner`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementate modulele pure `src/sim/autonomy/semantic-map.js`, `src/sim/autonomy/lane-graph.js` și `src/sim/autonomy/route-planner.js`: format validat `autonomy-map-v1` cu normalizare canonică imuabilă și generator determinist de hartă pe grilă de 120 m; graf direcționat imuabil cu vecinătăți filtrate pe acces, proiecție/localizare pe benzi (inclusiv benzi verticale) și index spațial 32 m cu plafoane 256 celule/bandă și 32768 referințe plus fallback la scanare completă; planner A* determinist `route-cost-v1` cu costuri pe lungime/viteză/penalități de turn/continuare/trafic, heuristică admisibilă, statusuri închise, rezolvare destinații serviciu, cache LRU versionat de 64 intrări cu invalidare și sarcini cooperative `{ step, dispose }` care resping starea stale. Teste deterministe noi în `tests/route-planner.test.mjs` (14 teste) și documentație actualizată.

Verificări executate și rezultat: `npm test -- route-planner` → 14 teste, 14 trecute, 0 eșuate; `npm test` → 46 teste, 46 trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 34 module, importuri/exporturi rezolvate, fără globals implicite, referințe asset valide); `npm run docs:map` → 34 module.

Fișiere și documente actualizate: `src/sim/autonomy/semantic-map.js`, `src/sim/autonomy/lane-graph.js`, `src/sim/autonomy/route-planner.js`, `tests/route-planner.test.mjs`, `Docs/DATA_FORMATS.md`, `Docs/AUTOPILOT.md`, `Docs/ARCHITECTURE.md`, `Docs/README.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modulele sunt pure și nu sunt încă integrate în `src/main.js`/bucla runtime; integrarea live road-context/actori rămâne pentru PBI 301+. Valorile implicite ale hărții de grilă (urban, 13.89 m/s, offset 7.5 m, inset 15 m) sunt configurabile și marcate ca propuneri de configurare, nu calibrare confirmată. Rezolvarea zonelor alege prima bandă lexicografică neblocată cu acces potrivit. Nu a fost rulat smoke browser deoarece nu s-au modificat fișiere runtime/UI.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-300` (commit `a69b8496`); integrat în main (conflict ARCHITECTURE rezolvat păstrând ambele secțiuni), `finish` → Done.
