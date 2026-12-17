---
id: "315"
title: "Dispatcher de taxiuri cu cost real și revendicări"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["310", "312", "313", "314"]
owner: null
started_at: null
completed_at: null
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

- [ ] Un taxi nu primește două cereri simultan; un taxi indisponibil nu este asignat.
- [ ] Aceeași cerere și stare a flotei produc aceeași alocare; costul și motivul sunt raportate.
- [ ] Replanificarea păstrează cererea și zona, iar eliberarea explică motivul terminal.
- [ ] Numărul de căutări și asignări per pas respectă bugetul documentat.

## Verificare

- `npm test -- dispatcher`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: De completat.

Verificări executate și rezultat: De completat.

Fișiere și documente actualizate: De completat.

Limitări sau follow-up: De completat.

## Definition of Done

- [ ] Criterii îndeplinite și verificate.
- [ ] Dovezi completate și documentație actualizată.
- [ ] Status Done și `completed_at` completat.
- [ ] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
