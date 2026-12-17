---
id: "292"
title: "Registru de oportunități, denominatori și ferestre de eligibilitate"
status: "To Do"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["289", "291"]
owner: null
started_at: null
completed_at: null
---

# 292 Registru de oportunități, denominatori și ferestre de eligibilitate

## Obiectiv

Fiecare oportunitate de condus are identitate stabilă, un singur rezultat per episod și reguli de eligibilitate/reacție independente de framerate.

## Starea actuală și ce lipsește

- Definește tipurile închise de oportunități (semafoare, STOP, lider, schimbare de bandă, coliziune, pickup/dropoff, intervenții manuale), outcome-urile și ciclul de viață.
- Implementează identitatea stabilă și denominatorii cumulativi, ferestrele de reacție și regulile de excludere a oportunităților trunchiate.
- Expune un read model pur pentru estimatori și pentru explicații, fără a depinde de renderer sau de HUD.

## Context și plan

- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 289 — Event bus validat și scheduler pe tick fix; trebuie să fie Done înainte de începere.
- 291 — Telemetrie pe tick, segmente, filtre de artefacte și normalizare; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Aceeași oportunitate nu este numărată de două ori, iar o oportunitate fără observație suficientă nu devine `ZERO`.
- [ ] Rezultatele sunt aceleași la rulări diferite de cadru pentru aceeași cronologie de tick-uri.
- [ ] Ferestrele de reacție și motivele de refuz sunt închise și raportate explicit.
- [ ] Numărul de identități și dimensiunea read model-ului respectă limitele documentate.

## Verificare

- `npm test -- opportunities`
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
