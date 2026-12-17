---
id: "302"
title: "Behavior FSM și recuperarea din blocaj"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["301"]
owner: null
started_at: null
completed_at: null
---

# 302 Behavior FSM și recuperarea din blocaj

## Obiectiv

Politica alege explicit comportamentele FOLLOW, STOP, YIELD, CHANGE_LANE, SERVICE și BLOCKED, cu motive și recuperare controlată.

## Starea actuală și ce lipsește

- Implementează tranzițiile FSM dintr-un context compact și fapte versionate de politică.
- Implementează detectarea lipsei de progres, escaladarea și recuperarea fără teleportare.
- Expune starea și motivul curent pentru explicații și HUD.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 301 — Road context autoritativ și index spațial semantic; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] FSM nu inventează tranziții și refuză contextul invalid sau nevalidat.
- [ ] `BLOCKED` are cauză explicită, iar ieșirea cere progres dovedit; `R` poate folosi recuperarea sigură.
- [ ] Aceleași intrări/tick-uri produc aceleași tranziții și aceleași motive.
- [ ] Nu există istoric nemărginit de decizii; limita de actori/decizii este respectată.

## Verificare

- `npm test -- behavior-fsm`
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
