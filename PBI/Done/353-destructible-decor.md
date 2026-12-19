---
id: "353"
title: "Decor destructibil și zone de joacă: fizică, stări și evenimente"
status: "Done"
phase: "F"
release: "V1"
priority: "P2"
module: "Haos și conținut"
depends_on: ["289", "301", "310", "340", "352"]
owner: "orchestrator"
started_at: "2026-12-19T19:19:36.995Z"
completed_at: "2026-12-19T23:51:38.850Z"
---

# 353 Decor destructibil și zone de joacă: fizică, stări și evenimente

## Obiectiv

Există șase arhetipuri de decor destructibil în trei zone de joacă, cu impulsuri, stări terminale pe generație, obstacole reale și limite de siguranță.

## Starea actuală și ce lipsește

- Generează zonele skid parking/ramp/demolition alley din datele reale ale hărții, cu obiecte și puncte de intrare.
- Implementează starea `INTACT → MOVED → BROKEN`, impulsurile masă×viteză, reacția vehiculului și obstacolele pentru contextul autonom.
- Implementează `DESTRUCTIBLE_BROKEN` idempotent per obiect/generație, lanțuri și excluderile structurale.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- [Docs/ASSETS.md](../../Docs/ASSETS.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 289 — Event bus validat și scheduler pe tick fix; trebuie să fie Done înainte de începere.
- 301 — Road context autoritativ și index spațial semantic; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 340 — Checkpoint-uri coerente, capture/restore și autosave la tick; trebuie să fie Done înainte de începere.
- 352 — Recuperare, reset lume și restore stil ca operații separate; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Clădirile, drumurile, intersecțiile, liniile STOP și semafoarele nu sunt niciodată destructibile.
- [x] Același impact produce aceeași stare/eveniment/reacție indiferent de modul MANUAL/LEARNING/AUTO.
- [x] Obiectele deplasate rămân obstacole reale în context, indiferent de cameră.
- [x] Limitele de obiecte, coliziuni, fragmente și identități sunt respectate.

## Verificare

- `npm test -- destructible`
- `node tools/verify.mjs`
- probe browser cu impact și reset

## Dovezi de finalizare

Rezultat implementare: Am implementat runtime-ul pur determinist de decor destructibil în `src/sim/destructible.js`: zonele `SKID_PARKING`/`RAMP`/`DEMOLITION_ALLEY` sunt derivate din date reale de layout (intersecție, bandă ≥60 m, trotuar ≥24 m) prin porturi injectate, cu 35 obiecte peste cele șase arhetipuri (gardă ușoară, con, ladă, coș, semn decorativ, mobilier stradal), opt pachete de reacție la fiecare al patrulea slot, 3 puncte de intrare și 2 rute per zonă, politicile de margine `REDIRECT_TO_ENTRY`/`CONTINUE_IN_LANE`/`STOP_AT_EDGE` și refuzuri închise pentru fapte de layout lipsă/invalide. Clădirile, drumurile, intersecțiile, liniile STOP și semafoarele sunt structurale și refuzate explicit (`STRUCTURAL_NOT_DESTRUCTIBLE`), layout-ul rămânând intact. Starea `INTACT → MOVED → BROKEN` este terminală per generație (doar restore/reset/generație nouă redeschide), impulsurile se acumulează față de pragurile provizorii documentate `mass × vMove`/`mass × vBreak`, reacția vehiculului este `min(impulse, mass × 12 m/s)` împărțit la masa vehiculului, iar același impact produce exact aceeași stare/eveniment/reacție în `MANUAL`/`LEARNING`/`AUTO` (modul/sursa sunt doar contorizate). Obiectele `MOVED` rămân în registrul fix de 96 obstacole (90 structurale + 6 coliziune live) și sunt raportate de `queryObstacles`/`obstacleFrame` independent de cameră/randare, iar `BROKEN` elimină coliderul. Evenimentul `DESTRUCTIBLE_BROKEN` este emis idempotent o singură dată per obiect+generație prin event bus-ul real, cu ID stabil și instigator real (vehicul sau lanț fizic; impacturile AI setând `creditPlayer: false`), lanțuri cu rază 2,6 m, ≤8 vecini și adâncime ≤3. Sunt impuse limitele: 96 obiecte, 192 fragmente, 6 coliziune live + 90 clădiri, 256 identități reținute (FIFO cu contor de evicție), 4096 evenimente replay, 4 voci de impact, 14 voci totale, 8 buffere audio, iar fragmentele cosmetice trăiesc 120 tick-uri cu `blocksTraffic: false`/`producesScore: false`/`createsCollisions: false` (LOW 1 vs HIGH 3 doar vizual, cu contor de drop). Sunt furnizate descriptori puri de feedback material (șase rate de playback, intensitate normalizată, light `< 0.85`, `AWAITING_GESTURE` cu `SHOCK_RING` și text explicit de efect vizual independent de audio). Snapshot-ul decor cu checksum PBI 351 este legat de sesiune/tip/worldEpoch, respinge atomic snapshot-uri străine/corupte/inconsistente și deschide o generație nouă; sunt publicate adaptoarele pentru slotul `decor` din checkpoint-ul PBI 340 și resetul PBI 352, cu reset idempotent la același tick și zero scrieri XP/score/ledger/profil. Calea de citire replay sigilat păstrează ordinea `DESTRUCTIBLE_BROKEN`/`WORLD_RESET` cu zero artefacte de simulare/fizică/politică/award/learning și fără reacție pentru evenimente absente. `src/main.js` compune minimal runtime-ul pe bucla fixă 120 Hz cu event bus-ul real, slotul `decor` din checkpoint și restore-ul savefile, expunând `sim.destructible`, `sim.decorCheckpointAdapter` și `sim.decorReset` sub `?test`. Am adăugat 16 teste deterministe și proba browser `tools/probe-destructible.mjs`.

Verificări executate și rezultat: `npm test -- destructible` → PASS 16/16; `npm test` → PASS 1119/1119 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 125 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (125 module în `Docs/CODE_MAP.md`); `npm run test:smoke` → PASS (primul cadru atins, `artifacts/smoke.png`); `node tools/probe-destructible.mjs` → PASS (impact MOVED→BROKEN, eveniment idempotent cu `aiCredit:false`, obstacol independent de cameră, reset generație 2/repeat `IDEMPOTENT`, restore generație 3, replay sigilat ordonat, zero console errors); probe browser secvențial pe starea integrată → PASS: `probe-persistence-ui`, `probe-savefile`, `probe-checkpoints`; celelalte probe existente au trecut pe ramura PBI.

Fișiere și documente actualizate: `src/sim/destructible.js`, `tests/destructible.test.mjs`, `tools/probe-destructible.mjs` (noi); `src/main.js`, `Docs/MISSIONS.md`, `Docs/TRAFFIC.md`, `Docs/PERSISTENCE.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Producția automată a impacturilor din fizica/incidentele live ale controller-ului de condus/flotă nu este montată; calea explicită reală `applyImpact`/`breakObject` este compusă și verificată. Nu sunt încă legate randarea Three.js a decorului/fragmentelor, playback-ul audio al materialelor, feedback-ul HUD sau UI-ul de replay — descriptorii/stările pure sunt furnizate pentru PBI 354. Orchestrarea live a operației PBI 352 reset/UI rămâne planificată; adaptorul pentru felia decor și `sim.decorReset` sunt publicate și testate. Layout-ul de trotuar folosește cadrele autorate 5 m × 90 m din `streets.sections` prin `createWorldLayoutPorts`. Istoricul identităților de evenimente `BROKEN` este mărginit FIFO peste generații (256), iar starea curentă de eveniment/incident/lanț se curăță la reset/restore.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-19: Claim → In Progress; implementat și verificat în worktree `pbi-353` (commit `6a8a4c15`); integrat în main (conflicte ROADMAP/main.js/CODE_MAP combinate cu PBI 344/356), verificat pe starea integrată, `finish` → Done.
