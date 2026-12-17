---
id: "300"
title: "Lane graph direcționat și route planner A*"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: []
owner: null
started_at: null
completed_at: null
---

# 300 Lane graph direcționat și route planner A*

## Obiectiv

Există un graf direcționat de benzi derivat din harta procedurală și un planner A* determinist cu costuri și cache versionat.

## Starea actuală și ce lipsește

- Construiește graful din grila de 120 m și datele semantice de hartă, cu noduri/muchii imuabile și vecinătăți valide.
- Implementează A* cu costuri, versiuni de graf/cost, blocaje, limite de expansiune și cache invalidat.
- Expune interogări pure pentru autopilot, taxi și debug; nu importă renderer/DOM.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- [Docs/ARCHITECTURE.md](../../Docs/ARCHITECTURE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- Niciuna.

## Criterii de acceptare

- [ ] Pentru fiecare pereche de noduri accesibile, plannerul returnează un traseu valid sau un motiv închis pentru imposibilitate.
- [ ] Costurile și departajarea sunt deterministe; cache-ul nu returnează trasee stale după schimbarea versiunii sau a blocajelor.
- [ ] Numărul de expansiuni și memoria cache-ului sunt plafonate.
- [ ] Graf și plannerul nu depind de Babylon/Three.js, DOM sau ceas.

## Verificare

- `npm test -- route-planner`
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
