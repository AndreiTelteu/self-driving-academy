---
id: "314"
title: "Program de cereri, validare și coadă mărginită de curse"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["313"]
owner: "orchestrator"
started_at: "2026-12-17T16:12:12.332Z"
completed_at: "2026-12-17T16:36:45.502Z"
---

# 314 Program de cereri, validare și coadă mărginită de curse

## Obiectiv

Cererile de cursă sunt generate determinist din program/seed, validate înainte de alocare și păstrate într-o coadă FIFO mărginită.

## Starea actuală și ce lipsește

- Implementează programul implicit și planul de cereri cu ID-uri stabile și niveluri LOW/NORMAL/HIGH.
- Validează pickup/dropoff, accesibilitatea, zonele distincte și ruta înainte de admiterea în coadă.
- Aplică limita 64 și politica de respingere a celei mai noi cereri.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/FLEET.md](../../Docs/FLEET.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 313 — Zone de serviciu și ancore de rute taxi; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Aceleași seed-uri și date de hartă produc aceleași cereri și aceeași ordine.
- [x] O cerere imposibilă nu intră în coadă și are motiv închis.
- [x] Coada nu depășește 64 și nu pierde tăcut cereri; refuzul este numărat.
- [x] Modulul nu alege taxiuri și nu creează curse.

## Verificare

- `npm test -- ride-demand`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Am implementat modulul pur `src/sim/ride-demand.js` (`ride-demand-v1`) peste zonele de serviciu PBI 313 și plannerul de rute: plan de cereri determinist din program/seed cu ID-uri semantice stabile (`ride-request:<namespace>:<windowId>:r<ordinal>`), niveluri `LOW`/`NORMAL`/`HIGH` ca metadată de prioritate care nu reordonează coada FIFO, plan implicit live 8×8 = 64 cereri (primul spawn la tick 120, ferestre de 120 tick-uri), selecție deterministă a zonelor reale pickup/dropoff, validare înainte de admitere cu statusuri închise și snapshot la creare, coadă FIFO mărginită la 64 (configurabil 1..64) cu politică `REJECT_NEWEST`, respingeri explicite `INVALID_REQUEST`/`QUEUE_OVERFLOW`, contoare de refuz, `advance(tick)` monoton cu eroare `Stale ride demand tick`, precum și `peek`/`dequeue`/`validation`/`validations`/`rejections`/`pending`/`stats`/`snapshot`/`reset({ preserveStats })`/`dispose`. Modulul nu alege taxiuri și nu creează curse.

Verificări executate și rezultat: `npm test -- ride-demand` → 14 teste, 14 trecute, 0 eșuate; `npm test` → 190 teste, 190 trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 45 module, importuri/exporturi, fără globals implicite, referințe asset valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (45 module).

Fișiere și documente actualizate: `src/sim/ride-demand.js` (nou), `tests/ride-demand.test.mjs` (nou), `Docs/TAXI.md`, `Docs/DATA_FORMATS.md` (secțiunea 10), `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/README.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modul pur de domeniu, neconectat încă în `src/main.js`/bucla live (conform scopului PBI 314); dispatcher-ul, FSM-ul curselor și compunerea live rămân PBI 315, 316 și 321. Valorile planului implicit live sunt calibrări propuse/documentate.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-314` (commit `c884ecd6`); integrat în main (conflict ARCHITECTURE rezolvat păstrând ambele secțiuni), `finish` → Done.
