---
id: "318"
title: "ETA cu interval și progres certificat al rutei"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["300", "316", "317"]
owner: "orchestrator"
started_at: "2026-12-18T11:25:16.994Z"
completed_at: "2026-12-18T11:50:38.067Z"
---

# 318 ETA cu interval și progres certificat al rutei

## Obiectiv

Cursa expune un ETA cu interval și un progres forward-only derivat din ruta reală, fără a inventa `0 s` când ruta lipsește.

## Starea actuală și ce lipsește

- Transformă traseul real al asignării și starea cursei în timp rămas cu interval și stare de serviciu.
- Implementează proiecția progresului pe hartă cu toleranță, fereastră și refuzul segmentelor anterioare.
- Implementează motivele închise pentru rută lipsă/stale/poziție invalidă/serviciu blocat.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 300 — Lane graph direcționat și route planner A*; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 317 — Porți fizice de pickup/dropoff cu dovezi de viteză și staționare; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] ETA folosește ruta planificată reală și nu viteza instantanee ca înlocuitor; lipsa rutei nu este `0 s`.
- [x] Progresul nu sare înapoi sau pe un segment anterior la o reproiectare validă.
- [x] O rută stale după replanificare produce un motiv explicit de indisponibilitate.
- [x] Rezultatele sunt deterministe pentru aceleași trasee, tick-uri și fapte.

## Verificare

- `npm test -- eta-progress`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat modulul pur `src/sim/eta-progress.js` (PBI 318) peste FSM-ul de cursă (316), lane graph-ul/planner-ul real (300) și ancorele de service zones (313): ETA cu interval din timpii planificați ai rutelor reale (`costSeconds` distribuit pe lane-uri, goluri de joncțiune doar ca distanță), stări de serviciu închise `FREE_FLOW`/`CONGESTED`/`BLOCKED` cu factori declarați și `SERVICE_BLOCKED`, viteză observată doar raportată (nu înlocuiește baza planificată), proiecție exactă pe hartă cu toleranță 4 m, fereastră forward-only, refuz de direcție opusă/segment anterior/lane ambiguu, progres certificat monoton, motive închise `ROUTE_MISSING`/`ROUTE_STALE`/`ROUTE_INVALID`/`POSITION_INVALID`/`OFF_ROUTE`/`SERVICE_BLOCKED`/`STALE_TICK`/`WRONG_RIDE`/`FOREIGN_VEHICLE`/`RIDE_TERMINAL`, verificare de prospețime cu semnături planner și re-interogare la încărcarea etapei după replanificare, `ARRIVED` cu 0 s fără rută inventată la pickup/dropoff, eliberarea estimării active la starea terminală cu ultimă estimare mărginită pentru panou, `referenceDuration` pentru tarife, reset/dispose și limite 64 active/128 ultime estimări. Teste deterministe adăugate în `tests/eta-progress.test.mjs`.

Verificări executate și rezultat: `npm test -- eta-progress` → 19/19 teste trecute; `npm test` → 797/797 teste trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri conforme manifestului, 95 module parsează cu importuri rezolvate, fără globals interzise, referințe asset valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (95 module).

Fișiere și documente actualizate: `src/sim/eta-progress.js` (nou), `tests/eta-progress.test.mjs` (nou), `Docs/TAXI.md` (§1, §2, §8.4 contract implementat), `Docs/ROADMAP.md` (starea capabilității Taxi/ETA), `Docs/ARCHITECTURE.md` (modul pur listat), `Docs/CODE_MAP.md` (regenerat).

Limitări sau follow-up: Modul pur de domeniu, neconectat încă în `src/main.js`/`src/core/runtime.js` sau bucla live; compunerea curselor live/preluării (321), tarifarea/decontarea (323), markerele pasager (319) și HUD/panoul flotă (347) rămân PBI-uri ulterioare. Nu s-a rulat smoke browser deoarece nu s-au modificat fișiere runtime/UI.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-318` (commit `d8d82c0f`); integrat în main (merge curat), `finish` → Done.
