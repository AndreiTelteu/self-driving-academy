---
id: "292"
title: "Registru de oportunități, denominatori și ferestre de eligibilitate"
status: "Done"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["289", "291"]
owner: "orchestrator"
started_at: "2026-12-17T16:41:51.654Z"
completed_at: "2026-12-17T17:21:18.989Z"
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

- [x] Aceeași oportunitate nu este numărată de două ori, iar o oportunitate fără observație suficientă nu devine `ZERO`.
- [x] Rezultatele sunt aceleași la rulări diferite de cadru pentru aceeași cronologie de tick-uri.
- [x] Ferestrele de reacție și motivele de refuz sunt închise și raportate explicit.
- [x] Numărul de identități și dimensiunea read model-ului respectă limitele documentate.

## Verificare

- `npm test -- opportunities`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat modulul pur `src/sim/opportunities.js` pentru PBI 292: registru mărginit de oportunități cu cinci tipuri închise (`STOP`, `RED`, `GREEN`, `YIELD`, `LANE_CHANGE`), rezultate/stări/motive de trunchiere închise, identitate deterministă stabilă (`deriveOpportunityId`, ordinal de ocurență monoton), deduplicare pe observații repetate, un singur rezultat per episod cu `contradictionTotal`, excluderea oportunităților trunchiate din denominatorii `certain`, denominatori cumulativi pe tip/motiv/outcome, admitere/retragere mărginită (terminalele cele mai vechi întâi, înregistrările `ENTERED` nu sunt evacuate), plafon de 8 segmente per oportunitate și dispose cu trunchiere `DISPOSED`. De asemenea: `createEligibilityWindows` cu etichete/clase/cauze închise și precedență monotonă blocată, `classifyObservability` fail-closed (declarație controlled-fixture sau verificare conservatoare pe semiunghiul vertical al FOV-ului plus `occluded: false`), ferestre de reacție deschise doar pentru stimuli observabili și eligibili, refuzuri închise `REACTION_REFUSAL_REASONS` contorizate explicit, degradarea eșantioanelor de preferință la reclasificare și `buildOpportunityReadModel`/`readModel()` înghețate, mărginite, cu distincție explicită între `UNAVAILABLE` (`value: null`) și zero real (`AVAILABLE`, `value: 0`). Fără DOM/renderer/HUD/ceas de perete/timeri/`Math.random`.

Verificări executate și rezultat: `npm test -- opportunities` → 14 teste, 14 pass, 0 fail; `npm test` → 223 teste, 223 pass, 0 fail pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 50 module, importuri/exporturi, fără globals implicite, referințe asset); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (50 module). Nu s-a rulat smoke browser deoarece PBI 292 este modul pur de domeniu, fără modificări în `main.js`/renderer/HUD.

Fișiere și documente actualizate: `src/sim/opportunities.js` (nou), `tests/opportunities.test.mjs` (nou), `Docs/TELEMETRY.md`, `Docs/LEARNING.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/README.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modul pur de domeniu; integrarea live în bucla de tick/telemetrie/producători și serviciile de metrici rămân planificate pentru PBI-urile dependente. Nu s-a adăugat snapshot/restore pentru registrele de oportunități/ferestre (nu este cerut de PBI 292). `LEARNING` cu `learningEligible: false` este mapat pe eticheta închisă `MANUAL_SEGMENT` (vocabularul documentat nu are etichetă separată), păstrând `segmentMode`/`learningEligible` pe fereastră.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-292` (commit `39309828`); integrat în main (conflict ROADMAP rezolvat păstrând ambele secțiuni), `finish` → Done.
