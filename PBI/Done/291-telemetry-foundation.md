---
id: "291"
title: "Telemetrie pe tick, segmente, filtre de artefacte și normalizare"
status: "Done"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["289", "290"]
owner: "orchestrator"
started_at: "2026-12-17T16:15:01.428Z"
completed_at: "2026-12-17T16:41:27.815Z"
---

# 291 Telemetrie pe tick, segmente, filtre de artefacte și normalizare

## Obiectiv

Datele de condus sunt capturate la 20 Hz și în evenimente cu tick exact, grupate în segmente valide și pregătite pentru dovezi de learning.

## Starea actuală și ce lipsește

- Implementează samplele de tick (20 Hz la 120 Hz), header-ele de segment, stările de închidere și deduplicarea pe segment ID.
- Implementează filtrul de artefacte/segmente parțiale, normalizarea pe clasele de vehicul și limitele de buffer.

## Context și plan

- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 289 — Event bus validat și scheduler pe tick fix; trebuie să fie Done înainte de începere.
- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Fiecare eșantion și eveniment păstrează tick-ul autoritativ; nu se folosesc cadre, HUD sau ceas real.
- [x] Segmentele au identitate, epoch, profil și motiv de închidere; duplicatele și segmentele neeligibile sunt raportate explicit.
- [x] Ferestrele parțiale/invalide nu produc valori inventate; normalizarea produce aceleași rezultate pentru aceeași clasă și intrare.
- [x] Consumul de memorie și lucru per tick sunt mărginite și documentate.

## Verificare

- `npm test -- telemetry`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementată fundația pură de telemetrie în `src/sim/telemetry.js` și `src/sim/segments.js`: recorder columnar mărginit pentru eșantioane la 20 Hz (la fiecare 6 tick-uri de 120 Hz), 114 B/eșantion, capacitate implicită 4096 eșantioane, maximum 8 segmente/8 MiB buget dens, politici explicite `DROP_OLDEST`/`DROP_NEWEST` și contoare de drop/refuz; header-e de segment înghețate cu identitate, epoch, profil, versiuni și `learningEligible` înghețat, stări `OPEN`/`CLOSED`/`INCOMPLETE`, motive de închidere închise și deduplicare pe segment ID cu raportare explicită a duplicatelor și segmentelor neeligibile; filtru de artefacte `COLLISION`/`TELEPORT`/`PAUSE`/`INCOMPLETE_SAMPLE` care păstrează doar prefixul pre-artefact cu grade explicite `COMPLETE`/`PARTIAL`/`TRUNCATED` și refuz fail-closed; normalizare pe clase cu p90 pe canale, valori SI brute, fracții de intenție independente de clasă, `aggressiveness`, marcare `CAPABILITY_LIMITED` ca limită inferioară și proiecție pe clasă de referință; snapshot/restore atomic și `dispose` cu păstrarea contoarelor cumulative.

Verificări executate și rezultat: `npm test -- telemetry` → 11 pass, 0 fail; `npm test` → 201 pass, 0 fail pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 47 module, importuri/exporturi, fără globals interzise, referințe asset valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (47 module). Smoke browser nu a fost necesar (modificări pure de domeniu, fără UI/main.js/runtime).

Fișiere și documente actualizate: `src/sim/telemetry.js`, `src/sim/segments.js`, `tests/telemetry.test.mjs`, `Docs/TELEMETRY.md`, `Docs/ARCHITECTURE.md`, `Docs/LEARNING.md`, `Docs/ROADMAP.md`, `Docs/README.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Doar fundația pură; integrarea live în `src/main.js`/`runtime`, registrul de oportunități și ferestrele de eligibilitate/reacție (PBI 292), catalogul de capabilități pe clase și rezolvarea claselor base/flotă, compactarea/stocarea segmentelor (PBI 339/341), metricile/KPI (PBI 299) și bucla live de learning rămân planificate. Capabilitățile mecanice ale claselor sunt furnizate explicit de apelant; valorile lipsă/necunoscute sunt refuzate, niciodată ghicite.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-291` (commit `5abf3de8`); integrat în main (conflict CODE_MAP regenerat), `finish` → Done.
