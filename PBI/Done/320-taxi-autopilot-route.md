---
id: "320"
title: "Autopilot taxi: urmărire rută, ancore și staționare"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["303", "304", "305", "306", "313", "316", "317"]
owner: "orchestrator"
started_at: "2026-12-18T11:25:41.834Z"
completed_at: "2026-12-18T13:06:12.003Z"
---

# 320 Autopilot taxi: urmărire rută, ancore și staționare

## Obiectiv

Un taxi autonom urmează ruta asignată, se apropie de ancoră, oprește și staționează pentru pickup/dropoff folosind aceeași stivă de autonomie.

## Starea actuală și ce lipsește

- Conectează route planner-ul, contextul rutier și controller-ele la execuția unei curse taxi.
- Implementează oprirea la ancoră, dwell-ul și reluarea după pickup/dropoff.
- Tratează rerutarea, blocajul și recuperarea fără a inventa pași fizici.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 303 — Cruise targets, following policy și control longitudinal; trebuie să fie Done înainte de începere.
- 304 — Control lateral și politică de schimbare a benzii; trebuie să fie Done înainte de începere.
- 305 — Politici de semafoare și STOP, cu dovezi de oprire; trebuie să fie Done înainte de începere.
- 306 — Priorități explicite, sidecar și politică de yield; trebuie să fie Done înainte de începere.
- 313 — Zone de serviciu și ancore de rute taxi; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 317 — Porți fizice de pickup/dropoff cu dovezi de viteză și staționare; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Taxiul ajunge în zona reală și finalizează etapa numai după regula de viteză/dwell.
- [x] Ruta urmată respectă semnale/STOP/priorități/yield ca orice actor autonom.
- [x] O rută blocată declanșează recuperarea/rerutarea documentată fără teleport.
- [x] Autopilotul demo/race existent rămâne separat și nu este declarat înlocuitor pentru acest stack.

## Verificare

- `npm test -- taxi-autopilot`
- probe browser cu cursă completă
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat modulul pur `src/sim/autonomy/taxi-autopilot.js` (PBI 320, `createTaxiAutopilot`, `320-taxi-autopilot-v1`), care conduce un taxi autonom pe ruta reală asignată folosind planner-ul/lane graph-ul, road context, behavior FSM, controllerele longitudinal/lateral, live-rules pentru semnale/STOP/priorități/yield, porțile fizice pickup/dropoff și blocked-recovery. Abordarea ancorei se face cu decelerație de 2,4 m/s² și toleranță de oprire 0,01 m, staționarea și finalizarea etapei se bazează exclusiv pe regula reală de viteză/dwell (360 intervale), după îmbarcare se comandă ruta reală spre dropoff din banda curentă, iar la terminal ruta de serviciu este eliberată și se reia o rută ambientală reală când `ambientDestination` este configurat. Rutele blocate declanșează rerutare reală prin planner sau raportare documentată `STAY_BLOCKED`/`REQUEST_RECOVERY` cu `teleportsVehicle: false`, fără teleportare. Read model-ul și jurnalul de evenimente sunt înghețate și mărginite. `src/sim/autopilot.js` (`pursue`) rămâne separat și neschimbat.

Verificări executate și rezultat: `npm test -- taxi-autopilot` → 8/8 teste trecute; `npm test` → 867/867 teste trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 103 module); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (103 module); `npm run test:smoke` → trecut; `node tools/probe-taxi-autopilot.mjs` → PASSED în Chrome cu cursă completă: dispatch → rută → pickup stop/dwell 360 tick-uri → dropoff stop/dwell 360 tick-uri → `COMPLETED` cu claim eliberat → ambient resume (ancore la 0,00053 m / 0,00065 m, pas fizic maxim 0,060 m, `journalLength: 11`, fără erori în consolă).

Fișiere și documente actualizate: `src/sim/autonomy/taxi-autopilot.js`, `tests/taxi-autopilot.test.mjs`, `tools/probe-taxi-autopilot.mjs`, `Docs/TAXI.md`, `Docs/AUTOPILOT.md`, `Docs/ARCHITECTURE.md`, `Docs/FLEET.md`, `Docs/ROADMAP.md`, `Docs/DATA_FORMATS.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Compunerea live în `src/main.js`/flotă, randarea și integrarea takeover/HUD rămân PBI 321; modulul pur a fost verificat prin teste deterministe și prin probe browser cu import dinamic direct în pagină. Canalul de recovery din live-rules rămâne vizibil în read model ca diagnostic, însă staționările legitime (start, roșu, STOP, dwell) nu sunt tratate ca blocaj; blocajele reale sunt conduse de faptele explicite de rută blocată și politica reală de blocked-recovery.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-320` (commit `82ee2f5e`); integrat în main (conflicte ARCHITECTURE/ROADMAP/TAXI combinate), `finish` → Done.
