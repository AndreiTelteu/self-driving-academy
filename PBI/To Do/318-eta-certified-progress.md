---
id: "318"
title: "ETA cu interval și progres certificat al rutei"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["300", "316", "317"]
owner: null
started_at: null
completed_at: null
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

- [ ] ETA folosește ruta planificată reală și nu viteza instantanee ca înlocuitor; lipsa rutei nu este `0 s`.
- [ ] Progresul nu sare înapoi sau pe un segment anterior la o reproiectare validă.
- [ ] O rută stale după replanificare produce un motiv explicit de indisponibilitate.
- [ ] Rezultatele sunt deterministe pentru aceleași trasee, tick-uri și fapte.

## Verificare

- `npm test -- eta-progress`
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
