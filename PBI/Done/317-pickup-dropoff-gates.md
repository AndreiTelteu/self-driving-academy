---
id: "317"
title: "Porți fizice de pickup/dropoff cu dovezi de viteză și staționare"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["313", "316"]
owner: "orchestrator"
started_at: "2026-12-18T10:59:59.360Z"
completed_at: "2026-12-18T11:24:47.395Z"
---

# 317 Porți fizice de pickup/dropoff cu dovezi de viteză și staționare

## Obiectiv

Pickup-ul și dropoff-ul se încheie numai când taxiul revendicat este în zona reală, sub viteza cerută, staționar pe tick-uri consecutive.

## Starea actuală și ce lipsește

- Implementează evaluarea zonei XZ, pragurile de viteză, durata de staționare la 120 Hz și resetarea dovezii la ieșire/tick lipsă.
- Implementează verificarile de stare, zonă greșită, viteză insuficientă și motivele închise.
- Emite evenimentele `PICKUP_COMPLETE`/`DROPOFF_COMPLETE` o singură dată și eliberează revendicarea la dropoff.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 313 — Zone de serviciu și ancore de rute taxi; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Sosirea vizuală fără oprire și staționare nu finalizează etapa.
- [x] Ieșirea din zonă, viteza peste prag, o deplasare peste toleranță sau un tick lipsă resetează dovada.
- [x] Zona vecină sau zona exclusiv dropoff este refuzată cu motiv; marginea zonei este tratată conform contractului.
- [x] Aceeași cursă nu poate finaliza pickup/dropoff de două ori.

## Verificare

- `npm test -- pickup-dropoff`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat modulul pur `src/sim/pickup-dropoff.js` (`createPickupDropoffGates`, `pickup-dropoff-v1`) peste FSM-ul de cursă PBI 316 și zonele de serviciu PBI 313. Evaluarea unică `evaluate({ rideId, taxiId, stage, tick, x, z, speedMps })` aplică ordinea închisă a verificărilor (tick → cursă → taxi revendicat → etapă deja finalizată → stare terminală → stare călătorie → zonă XZ cu graniță inclusivă → viteză ≤ 0.3 m/s → dwell staționar 360 intervale la 120 Hz cu toleranță de deplasare 0.05 m), refuză zona vecină/zonă exclusiv dropoff/zonă lipsă sau incompatibilă cu `WRONG_ZONE`, iar poziția în afara tuturor zonelor cu `NOT_AT_PICKUP`/`NOT_AT_DROPOFF`. Dovezile se resetează la ieșirea din zonă, viteză peste prag, deplasare peste toleranță, tick lipsă sau tick stale; un taxi străin nu consumă și nu resetează dovada altei curse. Evenimentele `ARRIVED_PICKUP`/`PICKUP_COMPLETE`/`ARRIVED_DROPOFF`/`DROPOFF_COMPLETE` folosesc ID-uri stabile derivate din `requestId`, se emit o singură dată, iar dropoff eliberează exact revendicarea cu `COMPLETED` prin lifecycle. Finalizările sunt păstrate în memorie mărginită (FIFO 128), astfel încât replay-ul returnează `duplicate: true` cu aceeași tranziție/release și fără al doilea eveniment sau release; `reset`/`dispose` nu eliberează revendicări. Limite: 64 dovezi active, 128 finalizări păstrate, 128 observații cache, 256 vârfuri poligon, 512 unități de cod per identitate.

Verificări executate și rezultat: `npm test -- pickup-dropoff` → PASS 21/21; `npm test` → PASS 747/747 pe starea integrată; `node tools/verify.mjs` → All checks passed (10 pack-uri, 93 module); `npm run docs:map` → PASS (93 module).

Fișiere și documente actualizate: `src/sim/pickup-dropoff.js` (nou), `tests/pickup-dropoff.test.mjs` (nou), `Docs/TAXI.md`, `Docs/DATA_FORMATS.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/FLEET.md`, `Docs/README.md`, `Docs/CODE_MAP.md` (regenerat).

Limitări sau follow-up: Modul pur de domeniu, neconectat încă în bucla live `src/main.js`; ETA/progres, markere pasager, autopilot taxi și compunerea curselor live/preluare rămân PBI 318–321.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-317` (commit `f9e5ce97`); integrat în main (conflicte ARCHITECTURE/ROADMAP combinate), `finish` → Done.
