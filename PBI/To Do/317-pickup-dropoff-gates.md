---
id: "317"
title: "Porți fizice de pickup/dropoff cu dovezi de viteză și staționare"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["313", "316"]
owner: null
started_at: null
completed_at: null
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

- [ ] Sosirea vizuală fără oprire și staționare nu finalizează etapa.
- [ ] Ieșirea din zonă, viteza peste prag, o deplasare peste toleranță sau un tick lipsă resetează dovada.
- [ ] Zona vecină sau zona exclusiv dropoff este refuzată cu motiv; marginea zonei este tratată conform contractului.
- [ ] Aceeași cursă nu poate finaliza pickup/dropoff de două ori.

## Verificare

- `npm test -- pickup-dropoff`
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
