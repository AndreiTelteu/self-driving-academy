---
id: "316"
title: "Ciclul de viață al cursei: stare, evenimente și snapshot"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["314", "315"]
owner: null
started_at: null
completed_at: null
---

# 316 Ciclul de viață al cursei: stare, evenimente și snapshot

## Obiectiv

Fiecare cursă urmează un FSM închis de la alocare la terminal, cu evenimente idempotente, tick monoton și snapshot/restore verificat.

## Starea actuală și ce lipsește

- Implementează stările `TO_PICKUP → PICKUP → TO_DROPOFF → DROPOFF → COMPLETED` plus `FAILED`/`CANCELLED` și motivele lor.
- Implementează identitatea stabilă, idempotența pe `eventId`, monotonicitatea tick-ului și deținerea revendicării.
- Implementează `snapshot`/`restore` sigur și limitele de curse/identități.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/FLEET.md](../../Docs/FLEET.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 314 — Program de cereri, validare și coadă mărginită de curse; trebuie să fie Done înainte de începere.
- 315 — Dispatcher de taxiuri cu cost real și revendicări; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Tranzițiile invalide sunt refuzate fără modificarea stării; o cursă terminală nu reînvie.
- [ ] Aceeași livrare de eveniment nu produce două tranziții sau două revendicări.
- [ ] Snapshot-ul readuce doar curse active cu revendicările reale; snapshot-ul corupt este refuzat.
- [ ] O cursă fără revendicare nu poate progresa și nu este pierdută tăcut.

## Verificare

- `npm test -- ride-fsm`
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
