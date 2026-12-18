---
id: "315"
title: "Dispatcher de taxiuri cu cost real și revendicări"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["310", "312", "313", "314"]
owner: "orchestrator"
started_at: "2026-12-17T23:38:35.373Z"
completed_at: "2026-12-18T00:06:11.856Z"
---

# 315 Dispatcher de taxiuri cu cost real și revendicări

## Obiectiv

Cererile validate sunt repartizate taxiurilor disponibile după costul real până la pickup, cu revendicări și eliberări idempotente.

## Starea actuală și ce lipsește

- Calculează costul cu plannerul real și alege taxiul disponibil cu cost minim și departajare stabilă pe ID.
- Exclude taxiurile blocate/avariate/offline/conduse de jucător și planifică ambele etape pickup→dropoff.
- Expune claim/release și toate motivele închise de refuz sau eliberare.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/FLEET.md](../../Docs/FLEET.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 312 — Migrarea `traffic.js` la adaptorul instanțiat al flotei; trebuie să fie Done înainte de începere.
- 313 — Zone de serviciu și ancore de rute taxi; trebuie să fie Done înainte de începere.
- 314 — Program de cereri, validare și coadă mărginită de curse; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Un taxi nu primește două cereri simultan; un taxi indisponibil nu este asignat.
- [x] Aceeași cerere și stare a flotei produc aceeași alocare; costul și motivul sunt raportate.
- [x] Replanificarea păstrează cererea și zona, iar eliberarea explică motivul terminal.
- [x] Numărul de căutări și asignări per pas respectă bugetul documentat.

## Verificare

- `npm test -- dispatcher`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat modulul pur `src/sim/dispatcher.js` (`315-dispatcher-v1`) deasupra zonei de servicii/plannerului real, cozii `ride-demand`, registrului de flotă și porturilor explicite de poziție/cerere: cost real pe ambele etape (taxi→pickup și pickup→dropoff) recalculat la asignare, selecție cu cost minim pe `pickupCostSeconds` și departajare stabilă pe `vehicleId`, filtrare taxiuri indisponibile/conduse de jucător/civilieni, blocare FIFO pe capul cozii, respingere permanentă `TRIP_UNREACHABLE` cu jurnal mărginit, bugete per pas (asignări și căutări de rută, all-or-nothing), revendicări/eliberări idempotente cu tabelul închis de motive de eliberare și statusuri următoare, politică `keepPlayerClaims`, `reset`/`dispose`, modele read-only înghețate și compatibilitate directă cu porturile `fleet-health`. Nu este încă legat în compoziția live.

Verificări executate și rezultat: `npm test -- dispatcher` → PASS 22/22; `npm test` → PASS 683/683 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 90 module, importuri/exporturi, fără globals interzise, referințe asset); `npm run docs:map` → PASS (90 module, `Docs/CODE_MAP.md` regenerat).

Fișiere și documente actualizate: `src/sim/dispatcher.js`; `tests/dispatcher.test.mjs`; `Docs/TAXI.md`; `Docs/DATA_FORMATS.md`; `Docs/ARCHITECTURE.md`; `Docs/ROADMAP.md`; `Docs/README.md`; `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modul pur de domeniu, neconectat încă la bucla live/`src/main.js` (curselor live/preluarea manuală rămân pentru PBI 321). `TRIP_UNREACHABLE` scoate capul cozii prin `dequeue()` deoarece `ride-demand` nu are API separat de eliminare; respingerea permanentă este înregistrată în jurnalul de respingeri al dispecerului. Fără test smoke de browser, deoarece nu s-au modificat runtime/UI.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-315` (commit `b07c4d92`); integrat în main (merge curat), `finish` → Done.
