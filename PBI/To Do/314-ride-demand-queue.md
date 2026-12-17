---
id: "314"
title: "Program de cereri, validare și coadă mărginită de curse"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["313"]
owner: null
started_at: null
completed_at: null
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

- [ ] Aceleași seed-uri și date de hartă produc aceleași cereri și aceeași ordine.
- [ ] O cerere imposibilă nu intră în coadă și are motiv închis.
- [ ] Coada nu depășește 64 și nu pierde tăcut cereri; refuzul este numărat.
- [ ] Modulul nu alege taxiuri și nu creează curse.

## Verificare

- `npm test -- ride-demand`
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
