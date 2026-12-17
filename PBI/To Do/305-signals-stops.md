---
id: "305"
title: "Politici de semafoare și STOP, cu dovezi de oprire"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["301", "302", "303"]
owner: null
started_at: null
completed_at: null
---

# 305 Politici de semafoare și STOP, cu dovezi de oprire

## Obiectiv

Vehiculele respectă sau reproduc explicit politica de semafor/STOP, cu o singură eșantionare per oportunitate și dovadă de oprire completă.

## Starea actuală și ce lipsește

- Implementează controllerul de semafoare, fazele, liniile de oprire și publicarea contextului.
- Implementează politica de semafor/STOP cu probabilitate, întârziere, offset și latch pe oportunitate.
- Distinge oprirea intenționată de oprirea impusă de lider/coadă și cere durată demonstrată.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 301 — Road context autoritativ și index spațial semantic; trebuie să fie Done înainte de începere.
- 302 — Behavior FSM și recuperarea din blocaj; trebuie să fie Done înainte de începere.
- 303 — Cruise targets, following policy și control longitudinal; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] O oprire completă este recunoscută numai după durata staționară dovedită, nu din HUD sau viteză instantanee.
- [ ] Trecerea pe roșu este consecința parametrului învățat când oportunitatea o permite, nu o scăpare nedeclarată.
- [ ] O oprire impusă de lider nu devine intenția STOP a șoferului.
- [ ] Toate deciziile sunt deterministe și au motiv închis.

## Verificare

- `npm test -- signals-stops`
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
