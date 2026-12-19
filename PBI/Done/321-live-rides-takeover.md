---
id: "321"
title: "Compunerea curselor live, preluare/manual și continuitate"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["290", "291", "296", "310", "315", "316", "317", "318", "319", "320"]
owner: "orchestrator"
started_at: "2026-12-18T13:06:41.519Z"
completed_at: "2026-12-19T16:51:06.463Z"
---

# 321 Compunerea curselor live, preluare/manual și continuitate

## Obiectiv

Flota reală execută cereri, curse, pickup/dropoff, ETA și pasageri în bucla live, iar jucătorul poate prelua sau reveni păstrând aceeași cursă.

## Starea actuală și ce lipsește

- Combină demand, dispatcher, FSM, gates, ETA, pasager și autopilot într-o singură buclă live la 120 Hz.
- Implementează preluarea taxiului, manual trip-ul, revenirea în AUTO și continuitatea revendicării/zonei/rutei.
- Conectează segmentele MANUAL/LEARNING la telemetrie și păstrează cursa și pasagerul la schimbările de mod.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/FLEET.md](../../Docs/FLEET.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 291 — Telemetrie pe tick, segmente, filtre de artefacte și normalizare; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 315 — Dispatcher de taxiuri cu cost real și revendicări; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 317 — Porți fizice de pickup/dropoff cu dovezi de viteză și staționare; trebuie să fie Done înainte de începere.
- 318 — ETA cu interval și progres certificat al rutei; trebuie să fie Done înainte de începere.
- 319 — Fazele pasagerului, ocupare și markere în lume; trebuie să fie Done înainte de începere.
- 320 — Autopilot taxi: urmărire rută, ancore și staționare; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] O cursă completă poate fi servită în AUTO, MANUAL sau LEARNING cu aceleași reguli fizice.
- [x] Preluarea păstrează `rideId`, `requestId`, `assignmentId`, zonele, pasagerul și revendicarea.
- [x] Recuperarea cu pasager termină cursa o singură dată cu motivul documentat și revenue zero.
- [x] Resetul de scenariu nu lasă curse/claim-uri/acțiuni orfane și nu inventează venit.

## Verificare

- `npm test -- live-rides`
- `npm run test:smoke`
- probe browser pickup→dropoff

## Dovezi de finalizare

Rezultat implementare: Am compus contractele live într-un serviciu unic `src/sim/taxi-service.js` în bucla fixă 120 Hz din `src/main.js`: demand/admitere, dispatch 10 Hz, ride FSM, gates fizice pickup/dropoff, ETA/progress, fleet actors/health, autopilot taxi, read models pasager/markere/HUD, tarif/ledger settlement, telemetrie MANUAL/LEARNING, takeover host/manual driving/return cu păstrarea identității ride/request/assignment/claim/zone/pasager, recovery cu pasager (`RECOVERED_WITH_PASSENGER`, o singură dată, revenue net zero) și scenario reset idempotent (`SCENARIO_RESET`, fără venit inventat). Am extins aditiv `src/sim/fleet-actors.js` cu `applyServicePose`/`releaseServicePose` și `externalDriver` și `src/sim/ride-fsm.js` cu `RECOVERED_WITH_PASSENGER`. La integrarea cu PBI 350/348 am păstrat compozițiile existente și am înlocuit referințele rămase la `passengerZones` din `src/main.js` cu `serviceZones` (instanța reală creată la inițializare), apoi am verificat din nou tot lanțul browser.

Verificări executate și rezultat: `npm test -- live-rides` → PASS 8/8; `npm test` → PASS 931/931 pe starea integrată (923 anterioare + 8 live-rides); `node tools/verify.mjs` → PASS (10 pack-uri, 110 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (110 module în `Docs/CODE_MAP.md`); `npm run test:smoke` → PASS (18 frames, primul cadru atins, `artifacts/smoke.png`); `node tools/probe-live-rides.mjs` → PASS (LIVE RIDES PROBE PASSED, consoleErrors 0: cursă AUTO pickup→dropoff, markere/HUD, takeover/manual/return, recovery cu pasager zero revenue, Home reset idempotent); probe browser secvențial pe starea integrată → PASS: `probe-kpi-city-ui`, `probe-missions-ui`, `probe-panel-foundation`, `probe-settings`, `probe-campaign`, `probe-passenger`, `probe-learning-ui`, `probe-fleet-actors`, `probe-taxi-autopilot`, `probe-traffic-adapter`.

Fișiere și documente actualizate: `src/sim/taxi-service.js` (nou), `src/main.js`, `src/sim/fleet-actors.js`, `src/sim/ride-fsm.js`, `tests/live-rides.test.mjs` (nou), `tests/ride-fsm.test.mjs`, `tools/probe-live-rides.mjs` (nou), `Docs/TAXI.md`, `Docs/FLEET.md`, `Docs/ARCHITECTURE.md`, `Docs/AUTOPILOT.md`, `Docs/LEARNING.md`, `Docs/ROADMAP.md`, `Docs/ECONOMY.md`, `Docs/CODE_MAP.md` (regenerat).

Limitări sau follow-up: Fizica host la takeover folosește maparea provizorie a șoferilor hero (compact→Kai, restul→Akari) până la catalogul de clase; calibrarea live demand este 8×1×600 tick-uri (primul spawn tick 120), planul implicit ride-demand rămâne 8×8; taxi-urile după anchor-ul de pickup pe aceeași bandă sunt filtrate (`ANCHOR_BEHIND`) în loc de reroute pe buclă; read model-ul global de pasageri urmează ride-ul activ canonic sau focusul taxiului; fără panou fleet/rides sau HUD complet mod/ride (PBI 347), fără persistență durabilă, compoziție completă reviews/KPI/company sau consumator complet al pipeline-ului de learning.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-321` (commit `3812f58d`); integrat în main pe 2026-12-19 (conflicte ARCHITECTURE/ROADMAP/CODE_MAP rezolvate, referințe `passengerZones` unificate la `serviceZones`), verificat pe starea integrată, `finish` → Done.
