---
id: "330"
title: "Evaluatori specializați I: confort, urmărire și semafoare/STOP"
status: "To Do"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["299", "303", "305", "328"]
owner: null
started_at: null
completed_at: null
---

# 330 Evaluatori specializați I: confort, urmărire și semafoare/STOP

## Obiectiv

Evaluatorii pentru confort, comparația de urmărire și semafoare/STOP folosesc exclusiv fapte reale și au praguri/refuzuri explicite.

## Starea actuală și ce lipsește

- Implementează evaluatorul de confort pe schema documentată, folosind trace-ul real al pasagerului și ferestrele de excludere.
- Implementează comparația de stil la urmărire și evaluatorii de semafoare/STOP cu prerechizite și eșec închis.
- Leagă rezultatele de `CHECKPOINT_REACHED`, `FULL_STOP`, `COMFORT_SAMPLE` și oportunitățile validate, fără scoruri din HUD.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 299 — Metrici de comportament, confort, serviciu și adaptoare KPI; trebuie să fie Done înainte de începere.
- 303 — Cruise targets, following policy și control longitudinal; trebuie să fie Done înainte de începere.
- 305 — Politici de semafoare și STOP, cu dovezi de oprire; trebuie să fie Done înainte de începere.
- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Fiecare evaluator este determinist și refuză datele lipsă/parțiale cu motiv.
- [ ] Confortul nu este amestecat cu stilul; o încălcare de semafor/STOP nu este mascată de un total.
- [ ] Rezultatele sunt identice pentru aceleași fapte și nu depind de cameră.
- [ ] Evaluatorii nu scriu profiluri sau XP.

## Verificare

- `npm test -- mission-evaluators-1`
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
