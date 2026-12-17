---
id: "306"
title: "Priorități explicite, sidecar și politică de yield"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["301", "302", "303", "305"]
owner: "orchestrator"
started_at: "2026-12-17T20:38:43.429Z"
completed_at: "2026-12-17T21:16:21.472Z"
---

# 306 Priorități explicite, sidecar și politică de yield

## Obiectiv

Intersecțiile au reguli explicite de prioritate și o politică de yield care acceptă sau refuză spații pe baza profilului și a contextului real.

## Starea actuală și ce lipsește

- Implementează sidecar-ul de priorități derivat din harta reală, conflictele și ordinea de trecere.
- Implementează politica de yield și decizia de acceptare/refuz în funcție de gap și viteză.
- Expune conflictele și motivul deciziei pentru explicații și debug.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 301 — Road context autoritativ și index spațial semantic; trebuie să fie Done înainte de începere.
- 302 — Behavior FSM și recuperarea din blocaj; trebuie să fie Done înainte de începere.
- 303 — Cruise targets, following policy și control longitudinal; trebuie să fie Done înainte de începere.
- 305 — Politici de semafoare și STOP, cu dovezi de oprire; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Conflictele și prioritățile provin din harta reală, nu din presupuneri de titlu sau ordine de array.
- [x] O manevră de yield acceptată/refuzată este raportată cu motiv închis și fără date inventate.
- [x] Situațiile de deadlock sau stagnare sunt detectate și raportate pentru recuperare.
- [x] Rezultatele sunt identice pentru aceleași fapte și seed-uri.

## Verificare

- `npm test -- priority-yield`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Am implementat fundațiile pure PBI 306: `src/sim/autonomy/priority-sidecar.js` pentru derivarea conflictelor din geometria reală a mișcărilor hărții, validarea strictă schema 1/SI a sidecar-ului (omisiuni, duplicate, contradicții, ID-uri străine și perechi neconflictuale respinse), reguli explicite `SIGNALIZED`/EQUAL vs `UNSIGNALIZED` cu ordine de abordare și straight-before-turn autorizate, interogări de prioritate independente de ordinea array-ului, predicția intervalurilor de ocupare din distanță/clearance/viteză, evaluare `observe()` cu mascare `UNKNOWN`, dwell `YIELD_OBSERVED` la 0,25 s (30 intervale reale la 120 Hz), dovadă `CROSSED_WITH_PRIORITY_EXPOSURE` interpolată cu respingere teleport/lipsă tick/clearance/coverage/actor nou și istoric mărginit pe identitate/epoch cu tombstones; și `src/sim/autonomy/yield-policy.js` pentru citirea cheii `yield_time_gap`, decizii stricte `ACCEPT`/`REFUSE`/`UNKNOWN` pe pachet versionat SI cu separare semnată și prag inclusiv, eșec închis pentru coverage locală/lipsă date/route/horizon/EQUAL/intervaluri indefinite, fapte FSM pentru yield, reguli all-way queue cu ordine `startedTick` și queue breaker de 8 s protejat de signal hold, plus detecție deadlock/stagnare și raportare recuperare pentru hold-uri `STOP`/`YIELD`/`BLOCKED` de 45 s. Totul este acoperit de 12 teste deterministe.

Verificări executate și rezultat: `npm test -- priority-yield` → 12 teste, 12 trecute, 0 eșuate; `npm test` → 567 teste, 567 trecute, 0 eșuate pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 78 module, importuri/exporturi, globals interzise, referințe asset); `npm run docs:map` → 78 module regenerate. Testul smoke în browser nu a fost rulat, deoarece PBI 306 adaugă doar module pure CPU și teste, fără modificări în `main.js`, renderer, HUD sau assets.

Fișiere și documente actualizate: `src/sim/autonomy/priority-sidecar.js`, `src/sim/autonomy/yield-policy.js`, `tests/priority-yield.test.mjs`, `Docs/AUTOPILOT.md` (§7.5–§7.6 marcate `Partial` cu note de implementare), `Docs/TRAFFIC.md` (§3.3, §3.4, §3.7), `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat).

Limitări sau follow-up: Modulele sunt fundații pure CPU, necablate în actorii live/adaptorul de reguli sau HUD; aplicarea eliberărilor de recuperare, contorizarea `blocked.stalledRecoveries`, wiring-ul live și marcarea cheii `yield_time_gap` în registrul de chei implementate pentru stratul de explicații rămân PBI-uri ulterioare (307/310/311/320/321 etc.).

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-306` (commit `889c05ca`); integrat în main (merge curat), `finish` → Done.
