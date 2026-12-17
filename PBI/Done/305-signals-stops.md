---
id: "305"
title: "Politici de semafoare și STOP, cu dovezi de oprire"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["301", "302", "303"]
owner: "orchestrator"
started_at: "2026-12-17T20:11:59.711Z"
completed_at: "2026-12-17T20:38:20.202Z"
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

- [x] O oprire completă este recunoscută numai după durata staționară dovedită, nu din HUD sau viteză instantanee.
- [x] Trecerea pe roșu este consecința parametrului învățat când oportunitatea o permite, nu o scăpare nedeclarată.
- [x] O oprire impusă de lider nu devine intenția STOP a șoferului.
- [x] Toate deciziile sunt deterministe și au motiv închis.

## Verificare

- `npm test -- signals-stops`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Am implementat fundațiile pure PBI 305 pentru semafoare și STOP: controller determinist de semafoare cu validarea programelor și a perechilor de conflict, faze pe domeniul 120 Hz, evenimente `SIGNAL_PHASE_CHANGED`, retry pe lotul rămas la eroare de listener și publicare de snapshots pentru contextul rutier (`src/sim/autonomy/signals.js`); politică de semafor cu citirea cheilor `red_stop_probability`, `green_start_delay`, `red_stop_line_offset`, `late_red_brake_threshold`, eșantionare/latch o singură dată per oportunitate (`red-compliance`), întârziere la verde, oprire la linie, frânare late-red și `CROSS_RED_BY_PROFILE` (`src/sim/autonomy/signal-policy.js`); producător de reguli STOP cu validarea liniilor autorizate, excluderea `SIGNAL`/`CROSSWALK`, selecție a celei mai apropiate linii din față, ID stabil de oportunitate, evenimente `STOP_APPROACH`/`FULL_STOP`/`STOP_LINE_CROSSED`, dovadă de staționare pe 120 Hz cu deplasare cumulată și plafon de eliberare (`src/sim/autonomy/stop-rules.js`); politică STOP cu roluri `FULL`/`ROLLING` lătchuite per oportunitate, prag inclusiv de dwell, raportare crossing, izolarea opririi impuse de lider de intenția STOP și compunerea faptelor pentru FSM (`src/sim/autonomy/stop-policy.js`); utilitare deterministe de eșantionare (`src/sim/autonomy/opportunity-sampling.js`). Toate deciziile au status/action/reason/diagnostic închise și sunt acoperite de `tests/signals-stops.test.mjs` (16 teste).

Verificări executate și rezultat: `npm test -- signals-stops` → 16 teste, 16 trecute, 0 eșuate; `npm test` → 455 teste, 455 trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 69 module, importuri/exporturi, globals interzise, referințe asset); `npm run docs:map` → 69 module regenerate. Testul smoke în browser nu a fost rulat, deoarece PBI 305 adaugă doar module pure CPU și teste, fără modificări în `main.js`, renderer, HUD sau assets.

Fișiere și documente actualizate: `src/sim/autonomy/signals.js`, `src/sim/autonomy/signal-policy.js`, `src/sim/autonomy/stop-rules.js`, `src/sim/autonomy/stop-policy.js`, `src/sim/autonomy/opportunity-sampling.js`, `tests/signals-stops.test.mjs`, `Docs/AUTOPILOT.md` (§§7.1–7.4 marcate `Partial` cu note de implementare), `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/TRAFFIC.md`, `Docs/CODE_MAP.md` (regenerat).

Limitări sau follow-up: Modulele sunt fundații pure, nu sunt cablate în adaptorul live de reguli/trafic sau în HUD; cablarea live rămâne în PBI-urile ulterioare. Domeniul de tick al semafoarelor este explicit 120 Hz (`ceil(durationS * 120 - 1e-9)`), nu un sub-domeniu 60 Hz. `stop-rules.js` are `dwellS` configurabil (implicit 1 s), iar `stop-policy.js` aplică separat `stop_dwell_time` învățat asupra duratei dovedite; un adaptor live poate alinia `dwellS` la profilul activ dacă este necesar.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-305` (commit `1500b089`); integrat în main (conflicte ARCHITECTURE/ROADMAP combinate), `finish` → Done.
