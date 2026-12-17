---
id: "289"
title: "Event bus validat și scheduler pe tick fix"
status: "Done"
phase: "A"
release: "V1"
priority: "P1"
module: "Fundație"
depends_on: ["288"]
owner: "orchestrator"
started_at: "2026-12-17T15:07:44.698Z"
completed_at: "2026-12-17T15:39:47.560Z"
---

# 289 Event bus validat și scheduler pe tick fix

## Obiectiv

Există un event bus cu identitate validată și un scheduler deterministic peste pasul fix de 120 Hz, folosit de toate domeniile.

## Starea actuală și ce lipsește

- Definește evenimente versionate cu `eventId`, tick, sesiune, epoch, entități și payload tipat; validează și refuză câmpurile necunoscute sau duplicate.
- Oferă decizii periodice și urgente fără drift, cu invalidare de context/cache și fără muncă dependentă de renderer.
- Integrează punctul de compunere din `src/main.js` fără a introduce stări globale în afara `src/core/runtime.js`.

## Context și plan

- [Docs/ARCHITECTURE.md](../../Docs/ARCHITECTURE.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- [Docs/ROADMAP.md](../../Docs/ROADMAP.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 288 — Harness de testare determinist pentru domenii pure; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Evenimentele invalide, cu tick stale, entități străine sau câmpuri extra sunt refuzate înainte de orice efect.
- [x] Două rulări cu aceleași seed-uri, tick-uri și intrări produc aceleași evenimente și decizii.
- [x] Schedulerul respectă frecvențele declarate la 120 Hz; nu folosește `Date`, `performance.now` sau DOM pentru decizii.
- [x] Buștenii/cozile au limite finite și nu cresc nemărginit în timpul unei sesiuni.

## Verificare

- `npm test -- events`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat `src/sim/events.js` cu event bus validat (plic versionat `{ version, eventId, type, tick, sessionId, worldEpoch, learningEpoch, entities, payload }`, scheme de payload tipate închise, parser JSON strict care refuză cheile duplicate, validare înainte de orice efect pentru câmpuri necunoscute/lipsă/duplicate, tick stale/futur, sesiune/epoch străin, entități străine), registre/loguri/cozi mărginite cu contoare de evacuare/refuz, și scheduler deterministic pe tick fix 120 Hz (perioade întregi exacte din frecvențe declarate, șase faze deterministe pe entity ID, invalidări urgente identitar-fenced cu coalescing, cache de decizii 6 tick-uri inclusiv, invalidare pe schimbare de scop/epoch, eroare de callback terminală fără stare parțială). Integrat în `src/main.js` în bucla fixă înainte de fizică/cursă și expus `sim.data().tick` + handle-uri `events`/`scheduler` sub `?test`. La integrarea cu PBI 336 s-a unificat declarația `simTick` și incrementul unic per tick (scheduler primește tick-ul curent, panoul primește tick-ul după increment). Adăugate 14 teste deterministe în `tests/events.test.mjs`.

Verificări executate și rezultat: `npm test -- events` → 14 pass, 0 fail; `npm test` → 71 pass, 0 fail pe starea integrată; `node tools/verify.mjs` → all checks passed (10 pack-uri, 36 module, importuri/exporturi, fără globals interzise, referințe asset); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (36 module); `npm run test:smoke` → passed (first frame 14 frames, `sim.data().tick` 41, interacțiuni race/pause/atlas/studio, `artifacts/smoke.png`, fără erori de consolă/pagină; doar warning-uri shader existente); `node tools/probe-panel-foundation.mjs` → passed cu 0 failures după integrarea `simTick`/`panelHost.update`.

Fișiere și documente actualizate: `src/sim/events.js` (nou), `tests/events.test.mjs` (nou), `src/main.js`, `Docs/ARCHITECTURE.md`, `Docs/CODE_MAP.md` (regenerat), `Docs/README.md`, `Docs/ROADMAP.md`.

Limitări sau follow-up: Fără consumatori de domeniu încă (PBI 290/291/301/322/328/353 vor înregistra tipuri de evenimente, entități și task-uri); nu s-a adăugat stare în `src/core/runtime.js` deoarece încă nu există un al doilea domeniu consumator; nu s-au implementat politicile/cozile de rută din documentele țintă.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-289` (commit `4f7e0c3f`); integrat în main cu rezolvarea conflictelor docs și unificarea `simTick` cu PBI 336, `finish` → Done.
