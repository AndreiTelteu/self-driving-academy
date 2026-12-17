---
id: "319"
title: "Fazele pasagerului, ocupare și markere în lume"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["316", "317"]
owner: null
started_at: null
completed_at: null
---

# 319 Fazele pasagerului, ocupare și markere în lume

## Obiectiv

Pasagerul are stare explicită (așteaptă, la bord, coborât) și markere vizuale `P`/`S`/`D` corelate cu cursa, fără ca randarea să decidă logica.

## Starea actuală și ce lipsește

- Implementează fazele de pasager și starea de ocupare din evenimentele cursei.
- Implementează randarea markerilor și a indicatorului de pasager în scena Three.js, cu pool-uri și fără mesh-uri per cadru.
- Ascunde/corectează markerii la reset, schimbare de sesiune sau curse terminale.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 317 — Porți fizice de pickup/dropoff cu dovezi de viteză și staționare; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Markerii reflectă starea reală a cursei și nu pot finaliza singuri pickup/dropoff.
- [ ] Un pasager nu există simultan în două taxiuri; resetul șterge markerele orfane.
- [ ] Randarea folosește resurse prealocate și nu blochează tick-ul.
- [ ] HUD-ul poate afișa faza și ocuparea din read model-ul pasagerului.

## Verificare

- `npm test -- passenger`
- `npm run test:smoke`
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
