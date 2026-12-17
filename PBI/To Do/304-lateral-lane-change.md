---
id: "304"
title: "Control lateral și politică de schimbare a benzii"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["300", "301", "302", "303"]
owner: null
started_at: null
completed_at: null
---

# 304 Control lateral și politică de schimbare a benzii

## Obiectiv

Vehiculul urmărește banda și poate schimba banda opțional pe baza gap-ului, avantajului de viteză și cooldown-ului, cu continuitate.

## Starea actuală și ce lipsește

- Implementează compilarea traseului în direcții și control lateral la 120 Hz cu limite fizice.
- Implementează decizia de schimbare a benzii, latch-ul de continuitate și cooldown-ul.
- Tratează manevrele nefezabile ca limitări raportate, nu ca evidență de comportament prudent.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 300 — Lane graph direcționat și route planner A*; trebuie să fie Done înainte de începere.
- 301 — Road context autoritativ și index spațial semantic; trebuie să fie Done înainte de începere.
- 302 — Behavior FSM și recuperarea din blocaj; trebuie să fie Done înainte de începere.
- 303 — Cruise targets, following policy și control longitudinal; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Manevra începută are continuitate și nu este re-validată/resetată la fiecare tick.
- [ ] Gap-ul și avantajul de viteză schimbă decizia; cooldown-ul este respectat.
- [ ] Fără suport de bandă/manevră, refuzul este explicit și nu se produce o traiectorie invalidă.
- [ ] Controlul lateral nu introduce frânare longitudinală ascunsă.

## Verificare

- `npm test -- lane-change`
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
