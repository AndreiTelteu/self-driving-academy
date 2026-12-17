---
id: "301"
title: "Road context autoritativ și index spațial semantic"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["289", "300"]
owner: null
started_at: null
completed_at: null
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

- [ ] Contextul identic pentru aceleași fapte/tick-uri și nu depinde de cameră sau renderer.
- [ ] Lipsa unei benzi/vecin nu este interpretată ca spațiu liber global; lipsurile sunt motiv închis.
- [ ] Invalidarea după schimbare de hartă/epoch/blocaj este imediată și nu lasă cache stale.
- [ ] Costul per interogare este mărginit de limitările de vecinătate documentate.

## Verificare

- `npm test -- road-context`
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
