---
id: "301"
title: "Road context autoritativ și index spațial semantic"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["289", "300"]
owner: "orchestrator"
started_at: "2026-12-17T15:40:20.383Z"
completed_at: "2026-12-17T15:59:27.646Z"
---

# 301 Road context autoritativ și index spațial semantic

## Obiectiv

Contextul rutier consumă fapte autoritative pe tick și oferă bandă, lider, semnal, conflicte, obstacole și vecinătăți locale fără scanează toată lumea.

## Starea actuală și ce lipsește

- Implementează indexul spațial semantic și construcția contextului din snapshot-uri validate.
- Tratează explicit faptele incomplete/lipsă și invalidarea urgentă când contextul devine stale.
- Pune la dispoziție cache-ul sigur pentru decizii și interogări de obstacole.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 289 — Event bus validat și scheduler pe tick fix; trebuie să fie Done înainte de începere.
- 300 — Lane graph direcționat și route planner A*; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Contextul identic pentru aceleași fapte/tick-uri și nu depinde de cameră sau renderer.
- [x] Lipsa unei benzi/vecin nu este interpretată ca spațiu liber global; lipsurile sunt motiv închis.
- [x] Invalidarea după schimbare de hartă/epoch/blocaj este imediată și nu lasă cache stale.
- [x] Costul per interogare este mărginit de limitările de vecinătate documentate.

## Verificare

- `npm test -- road-context`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat modulul pur `src/sim/autonomy/spatial-index.js` (index spațial semantic 3D pentru vehicule/obstacole ca sfere și zone ca prisme verticale cu poligon X/Z concav, testări exacte de intersecție/tangență, separare pe înălțime pentru pasaje supraterane, `upsert`/`remove` atomice cu identitate/incarnație, grid 16 m cu fallback/exhaustive și statistici) și `src/sim/autonomy/road-context.js` (cadre canonice pe tick din fapte validate, cache de decizie 110 intrări cu vârstă maximă 6 tick-uri inclusiv, context per actor cu proiecție bandă, lider semantic pe aceeași bandă dirijată, vecinătăți stânga/dreapta, semnale cu motive închise distincte, relații de prioritate din sidecar explicit cu gap `UNKNOWN`/`LOCAL_ONLY` implicit, interogări locale de obstacole/entități și invalidare imediată la schimbare de hartă/epoch/blocaj/identitate/cadru/tick stale). Actualizat documentația de contract și regenerat `Docs/CODE_MAP.md`.

Verificări executate și rezultat: `npm test -- road-context` → 16 teste, 16 trecute, 0 eșuate; `npm test` → 135 teste, 135 trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 40 module, importuri/exporturi, globals, referințe asset); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (40 module).

Fișiere și documente actualizate: `src/sim/autonomy/spatial-index.js`, `src/sim/autonomy/road-context.js`, `tests/road-context.test.mjs`, `Docs/DATA_FORMATS.md`, `Docs/AUTOPILOT.md`, `Docs/ARCHITECTURE.md`, `Docs/README.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modulele sunt pure CPU și nu sunt încă integrate în `src/main.js`/`runtime.js` sau în actorii live de trafic; integrarea rămâne pentru PBI-urile ulterioare. Poligoanele de intersecție sunt derivate ca convex hull al punctelor `TURN` autorate (schema hărții nu are poligon explicit). Proiecția pe bandă folosește coridorul lateral propus documentat de 4 m și toleranța de înălțime 1,5 m. Consumul sidecar-ului de prioritate este contractul minimal PBI 301; derivarea completă a sidecar-ului rămâne PBI 306. Nu s-a rulat smoke browser deoarece nu s-au modificat fișiere runtime/UI.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-301` (commit `f4a2c37b`); integrat în main, `finish` → Done.
