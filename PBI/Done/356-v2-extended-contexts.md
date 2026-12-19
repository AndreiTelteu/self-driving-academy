---
id: "356"
title: "Contexte V2 extinse: pietoni, pericole, rutare și opriri de serviciu"
status: "Done"
phase: "G"
release: "V2"
priority: "P3"
module: "Extensii V2"
depends_on: ["301", "306", "310", "311", "313", "355"]
owner: "orchestrator"
started_at: "2026-12-19T19:14:22.130Z"
completed_at: "2026-12-19T19:55:26.686Z"
---

# 356 Contexte V2 extinse: pietoni, pericole, rutare și opriri de serviciu

## Obiectiv

Politica comună consumă contexte V2 reale (pietoni, pericole, rutare avansată, semnale/yield extins, opriri de serviciu) fără a introduce personalități ascunse.

## Starea actuală și ce lipsește

- Extinde contextul rutier și indexul cu pietoni, pericole, zone de traversare și contexte extinse de rutare/serviciu.
- Aplică aceeași politică/profil tuturor actorilor, cu fapte la 120 Hz și explicații pentru noile decizii.
- Asigură compatibilitatea cu V1 și absența oricărei cerințe de walking/pietoni pentru V1.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 301 — Road context autoritativ și index spațial semantic; trebuie să fie Done înainte de începere.
- 306 — Priorități explicite, sidecar și politică de yield; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 311 — Adaptor live pentru regulile de trafic și observația jucătorului; trebuie să fie Done înainte de începere.
- 313 — Zone de serviciu și ancore de rute taxi; trebuie să fie Done înainte de începere.
- 355 — Catalogul V2: 56 chei R, migrare V1→V2 și rollback; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Pietonii/pericolele sunt fapte autoritative și nu depind de cameră sau randare.
- [x] Politica V2 nu schimbă rezultatele V1 când cheile R nu sunt folosite.
- [x] Toate refuzurile și explicațiile noilor contexte au motive închise.
- [x] Nicio capabilitate V1 nu depinde de implementarea V2.

## Verificare

- `npm test -- v2-contexts`
- probe browser cu pietoni/pericole
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Am implementat modulele pure deterministe `src/sim/autonomy/v2-contexts.js` și `src/sim/autonomy/v2-policy-keys.js`: index de context V2 autoritativ pe tick-uri peste harta semantică/lane graph/service zones reale pentru actori, pietoni, pericole, zone de traversare, rute reale/alternative K-shortest cu metrici de viraje/semafoare/congestie și opriri de serviciu, cu validare închisă a faptelor SI (tick lipsă/expirat/viitor, unități greșite, valori non-finite/în afara range-ului, actori străini, zone/benzi/intersecții necunoscute, tipuri/fapte nesuportate, duplicate/conflicte, limite) și fără dependențe de cameră/randare/ceas/random/store. `compileV2ContextProfile`/`makeV2ContextProfile` validează profiluri V1/V2 și acoperă 32 de chei R cu consumatori reali în politica comună `createV2ContextPolicy` pentru toți actorii (`TAXI`/`CIVILIAN`/`PLAYER`/`GENERIC`, aceleași reguli): pietoni (yield, clearance cu prag `track + 0.5 m`, frână de urgență, evasive steer, viteză crosswalk, claxon), pericole (întârziere de reacție, clearance obstacol), rutare avansată (toate cele cinci ponderi/penalizări, patience reroute, U-turn, reverse recovery), semnale/yield/STOP extins (`red_run_gap_acceptance` cu prag 3 s și refuz la gap necunoscut, yellow stop/commit, green launch, priority assertiveness cu prag/inert, all-way patience, rolling stop plafonat 2.5 m/s, blocked intersection entry plafonat 0.5 cu veto pe exit ocupat) și opriri de serviciu (viteze pickup/dropoff, distanțe curbă, precizie cu prag 0.05 m și verificare în bay, dwell pickup, gate-uri de plecare, scale occupied pentru accelerație/laterală plafonate de confort/curbă/adesiune). Sunt aplicate plafoanele/pragurile fail-closed documentate, refuzurile și deciziile folosesc vocabulare închise, iar explicațiile imuabile `055-decision-explanation-v1` includ doar cheile efectiv consumate (builder-ul existent extins doar cu tokenuri V2 închise și influențe din cele 32 chei acoperite; celelalte 24 chei R rămân `UNSUPPORTED_KEY`). Pentru profilurile V1 sau când cheile R nu sunt folosite, semnalele/STOP/yield deleghează byte-identic către politicile V1 neschimbate; catalogul V2/registrul de capabilități/estimarea rămân neschimbate și nicio capabilitate V1 nu depinde de V2. `src/main.js` expune doar sub `?test` handle-ul read-only `sim.v2Contexts` peste `serviceZones` reale, fără a schimba bucla normală de condus. Am adăugat 21 de teste deterministe și proba browser `tools/probe-v2-contexts.mjs`.

Verificări executate și rezultat: `npm test -- v2-contexts` → PASS 21/21; `npm test` → PASS 1092/1092 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 123 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (123 module în `Docs/CODE_MAP.md`); `npm run test:smoke` → PASS (primul cadru atins, `artifacts/smoke.png`); `node tools/probe-v2-contexts.mjs` → PASS (pietoni/pericole injectate la tick-uri, paritate între tipuri de actori, independență de cameră, scale occupied, rute reale, semnale/all-way extins, refuzuri închise, baseline V1 egal, zero scrieri de progres, zero console errors); `node tools/probe-savefile.mjs` → PASS; `node tools/probe-checkpoints.mjs` → PASS; celelalte 14 probe existente au trecut secvențial pe ramura PBI.

Fișiere și documente actualizate: `src/sim/autonomy/v2-contexts.js`, `src/sim/autonomy/v2-policy-keys.js`, `tests/v2-contexts.test.mjs`, `tools/probe-v2-contexts.mjs` (noi); `src/sim/autonomy/decision-explanation.js`, `src/main.js`, `Docs/AUTOPILOT.md`, `Docs/PARAMETERS.md`, `Docs/TRAFFIC.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Contextele V2 extinse sunt module pure; consumul lor în bucla live/fleet/rules rămâne planificat, iar `src/main.js` doar creează handle-ul de diagnostic `sim.v2Contexts` sub `?test` peste service zone reale. 32 din 56 chei R au consumatori puri în politica de context V2; celelalte 24 rămân neconsumate/rezervate, toate cele 56 rămân `RESERVED`/`implemented: false`/`estimable: false`/`learnable: false`/`evidence: null`, iar registrul de capabilități/limita de estimare V2 sunt neschimbate; fără estimatori R, evidence ledger, learning/persistență, runtime store/UI V2 sau cele 15 provocări extinse. Căutarea rutelor alternative este K-shortest deterministă mărginită (max 4 alternative, 4096 expansiuni). Dwell-ul de serviciu folosește `pickup_dwell_time` pentru pickup (nu există cheie de dropoff-dwell, deci dropoff dwell 0); precizia `pickup_stop_precision` cu pragul 0.05 m se aplică pickup/dropoff. Refuzurile pentru inputuri malformate fără actor/scope valid au motiv închis dar pot avea `explanation: null`.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-19: Claim → In Progress; implementat și verificat în worktree `pbi-356` (commit `8d2d1b0c`); integrat în main (conflict ROADMAP rezolvat păstrând PBI 352/355), verificat pe starea integrată, `finish` → Done.
