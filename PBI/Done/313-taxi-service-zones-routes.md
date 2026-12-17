---
id: "313"
title: "Zone de serviciu și ancore de rute taxi"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["300", "308"]
owner: "orchestrator"
started_at: "2026-12-17T15:40:29.902Z"
completed_at: "2026-12-17T16:11:50.560Z"
---

# 313 Zone de serviciu și ancore de rute taxi

## Obiectiv

Harta procedurală produce zone de pickup/dropoff valide și rute taxi accesibile, determinist și fără zone imposibile.

## Starea actuală și ce lipsește

- Generează determinist zone dreptunghiulare aliniate grilei, cu excluderi și verificare de accesibilitate.
- Construiește ancore de bandă/rute pentru pickup/dropoff și pentru circulația taxiurilor.
- Expune zonele și rutele ca date pure pentru demand, dispatch, ride FSM și HUD.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 300 — Lane graph direcționat și route planner A*; trebuie să fie Done înainte de începere.
- 308 — Registru de flotă cu identități, clase și configurări deterministe; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Zonele sunt în interiorul lumii și nu se suprapun peste clădiri/ape/zone interzise.
- [x] Fiecare zonă are cel puțin o ancoră de bandă accesibilă și o rută reală către celelalte zone relevante.
- [x] Aceleași date de hartă/seed produc aceleași zone și rute.
- [x] O zonă fără acces este raportată explicit și nu este folosită în cereri.

## Verificare

- `npm test -- service-zones`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat modulul pur `src/sim/service-zones.js` (contract `service-zones-v1`) peste harta semantică, lane graph-ul și route planner-ul din `src/sim/autonomy/*`: generare deterministă de zone dreptunghiulare aliniate grilei pe centrele benzilor de la bordură (implicit 24 zone țintă, 14 m × 3.2 m, offset 7.5 m, selecție din seed uint32, `zoneId` semantic `zone:<laneId>:mid:<kind>`, tipuri `PICKUP`/`DROPOFF`/`BOTH`), suport pentru zone autorate, verificare limite lume, excluderi `BUILDING`/`WATER`/`FORBIDDEN` (dreptunghi sau poligon simplu, suprapunere inclusiv pe frontieră), acces TAXI pe banda ancorei și verificarea proiecției ancorei pe bandă (toleranță 0.05 m), verificare de accesibilitate și rute reale pentru toate perechile de zone active prin plannerul A* (`route-cost-v1`, `READY`), plus rută ciclică de circulație pentru taxiuri. Zonele/candidatele fără acces sau invalide sunt raportate explicit în `closedZones()` cu motive închise (`INVALID_ZONE`, `NO_TAXI_ACCESS`, `NO_ACCESSIBLE_LANE`, `ANCHOR_MISSING`, `ANCHOR_OFF_LANE`, `OUTSIDE_WORLD`, `BUILDING_OVERLAP`, `WATER_OVERLAP`, `FORBIDDEN_OVERLAP`, `NO_ROUTE`) și excluse complet din harta activă, `zones()`, `pickupZones()`, `dropoffZones()`, `anchors()`, rute și circulație. API-ul expune date pure înghețate (`map`, `graph`, `zones()`, `zone()`, `anchors()`, `anchor()`, `routes()`, `routeBetween()`, `circulationRoutes()`, `circulationRoute()`, `closedZones()`, `stats()`, `snapshot()`), `createPlanner(options?)` pentru replanificare live caller-owned și helperii `pointInServiceZone()` (frontieră inclusă), `zoneAllowsPickup()` și `zoneAllowsDropoff()`.

Verificări executate și rezultat: `npm test -- service-zones` → 10 teste, 10 trecute, 0 eșuate; `npm test` → 145 teste, 145 trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri conforme manifestului, 41 module parsate, importuri/exporturi rezolvate, fără globals implicite, referințe asset valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (41 module).

Fișiere și documente actualizate: `src/sim/service-zones.js` (nou), `tests/service-zones.test.mjs` (nou), `Docs/DATA_FORMATS.md` (secțiunea 9 `service-zones-v1`), `Docs/TAXI.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/README.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modulul este pur date și nu este încă integrat în `src/main.js`, `runtime` sau bucla live de curse/UI. Valorile implicite de generare (24 zone, 14 × 3.2 m, offset 7.5 m) sunt calibrare propusă, nu calibrare confirmată de gameplay. Excluderile sunt date explicite furnizate de apelant/hartă, fără citirea mesh-urilor lumii. Rutele precalculate folosesc `route-cost-v1` fără blocaje/trafic; dispatch-ul/ETA live trebuie să folosească `createPlanner(options?)` pentru replanificare. Nu s-a rulat smoke browser deoarece nu s-au modificat fișiere runtime/UI.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-313` (commit `6efcedbf`); integrat în main (conflicte docs combinate, secțiunea service-zones renumerotată 9 în DATA_FORMATS), `finish` → Done.
