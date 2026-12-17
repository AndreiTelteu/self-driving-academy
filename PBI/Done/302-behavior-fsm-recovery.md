---
id: "302"
title: "Behavior FSM și recuperarea din blocaj"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["301"]
owner: "orchestrator"
started_at: "2026-12-17T15:59:40.179Z"
completed_at: "2026-12-17T16:31:57.357Z"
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

- [x] FSM nu inventează tranziții și refuză contextul invalid sau nevalidat.
- [x] `BLOCKED` are cauză explicită, iar ieșirea cere progres dovedit; `R` poate folosi recuperarea sigură.
- [x] Aceleași intrări/tick-uri produc aceleași tranziții și aceleași motive.
- [x] Nu există istoric nemărginit de decizii; limita de actori/decizii este respectată.

## Verificare

- `npm test -- behavior-fsm`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementate modulele pure `src/sim/autonomy/behavior-fsm.js` și `src/sim/autonomy/blocked-recovery.js` pentru PBI 302. FSM-ul folosește stări închise `FOLLOW`/`STOP`/`YIELD`/`SERVICE`/`CHANGE_LANE`/`BLOCKED`, motive și tabel de tranziții închise, validează contextul canonic de road-context (identitate, sesiune/epoch, prospețime ≤ 6 tick-uri, discontinuitate, completitudine) și fapte de politică versionate legate de versiunea profilului și tick-ul sursă; aplică prioritatea deterministă, idempotență pe tick, golirea deciziei la schimbarea autorității, fără decizii `AUTO` în `MANUAL`/`LEARNING`, limite de 110 actori și 1024 identități/epoch și fără istoric de decizii. Recuperarea din blocaj este pură, fără stare reținută, cu latch de nouă câmpuri primitive ținut de apelant, cauze/escălare monotonă `NONE -> WAITING -> REROUTE -> RECOVERY/STAY_BLOCKED`, detectare progres doar din viteză longitudinală și proiecție reală `locateLane`, eliberare după 24 tick-uri continue de progres, maximum 2 rerute cu cooldown 600 tick-uri, rute cu `blockedRerouteCostVersion`, dovadă rutieră reală pentru `REQUEST_RECOVERY` și `teleportsVehicle: false`; `evaluateAuthorityReentry` acoperă `MANUAL_AUTHORITY`, `ON_LANE`, `DRIVE_TO_LANE`, recuperarea sigură și `REENTRY_IMPOSSIBLE`.

Verificări executate și rezultat: `npm test -- behavior-fsm` → 18 teste, 18 trecute, 0 eșuate; `npm test` → 176 teste, 176 trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 44 module, importuri/exporturi, fără globals implicite, referințe asset valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (44 module).

Fișiere și documente actualizate: `src/sim/autonomy/behavior-fsm.js` (nou), `src/sim/autonomy/blocked-recovery.js` (nou), `tests/behavior-fsm.test.mjs` (nou), `Docs/AUTOPILOT.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modulele sunt pure CPU și nu sunt încă integrate în `src/main.js`, actorii live, bucla de frame, planner/scheduler sau adaptorul de reguli live (PBI-urile ulterioare 303–307, 310–311, 320–321). Domeniul de tick adoptat explicit este 120 Hz: stagnare 240 tick-uri (2 s), așteptare rerutare 240 tick-uri (2 s), eliberare 24 tick-uri (0,2 s), cooldown rerutare 600 tick-uri (5 s, limită inclusivă).

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-302` (commit `41b8c8e3`); integrat în main (conflict ARCHITECTURE rezolvat păstrând ambele secțiuni), `finish` → Done.
