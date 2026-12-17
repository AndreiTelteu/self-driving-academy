---
id: "330"
title: "Evaluatori specializați I: confort, urmărire și semafoare/STOP"
status: "Done"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["299", "303", "305", "328"]
owner: "orchestrator"
started_at: "2026-12-17T20:38:51.933Z"
completed_at: "2026-12-17T21:08:54.995Z"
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

- [x] Fiecare evaluator este determinist și refuză datele lipsă/parțiale cu motiv.
- [x] Confortul nu este amestecat cu stilul; o încălcare de semafor/STOP nu este mascată de un total.
- [x] Rezultatele sunt identice pentru aceleași fapte și nu depind de cameră.
- [x] Evaluatorii nu scriu profiluri sau XP.

## Verificare

- `npm test -- mission-evaluators-1`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Am implementat evaluatorii specializați puri pentru PBI 330 în `src/sim/missions/`: `comfort-objective-v1` (`evaluateComfortObjective`, `comfortObjectiveGate`) pe trace real de pasager și ferestre de excludere inclusive, cu praguri din catalog (`2 m/s²`, `2 m/s³`), toleranță `1e-9`, stări `PASSED`/`FAILED`/`NO_PASSENGER`/`INSUFFICIENT_DATA`/`WINDOW_EXCEEDED`, separare strictă de stil (`styleFidelity: NOT_USED`, `styleScoreUsed: false`) și link `COMFORT_SAMPLE`; `follow-objective-v1` (`evaluateFollowObjective`, `followObjectiveGate`) care compară exact două profiluri distincte pe scenarii autorizate (4/8/12/20 m/s; 12/14/16/30 m), folosind politica reală `evaluateFollowing` și estimatorii reali `following_time_headway`/`following_min_gap`, cu toleranțe 0.1 s / 0.5 m, separări `HEADWAY`/`MINIMUM_GAP`/`BOTH`/`NONE`/`UNIDENTIFIED` și `SINGLE_SPEED_CANNOT_IDENTIFY`; `signals-objective-v1` (`evaluateSignalsObjective`, `signalsObjectiveGate`) pe oportunități validate + ferestre de eligibilitate potrivite câmp cu câmp, două opriri complete reale ≥1.5 s, verdicturi și explicații închise, non-încălcări `TRAFFIC_STOP`/`BLOCKED_GREEN`/`EXTERNAL_CONSTRAINT`, `SignalConsequence` care copiază exact valoarea estimatorului fără recalculare/publicare, refuz pentru reacții acceptate pe ferestre constrânse și pentru încălcări fără a doua jumătate observabilă. Toate rezultatele sunt înghețate, deterministe, fără dependențe de cameră/HUD/ceas/`Math.random` și cu contoare structurale zero pentru profiluri/XP.

Verificări executate și rezultat: `npm test -- mission-evaluators-1` → 15/15 teste trecute; `npm test` → 512/512 teste trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 75 module, importuri/exporturi, fără globals interzise, referințe asset); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (75 module).

Fișiere și documente actualizate: `src/sim/missions/common.js`, `src/sim/missions/comfort-objective.js`, `src/sim/missions/follow-objective.js`, `src/sim/missions/signals-objective.js`, `tests/mission-evaluators-1.test.mjs`, `Docs/MISSIONS.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Fără limitări funcționale în scope-ul PBI 330; modulele pure nu sunt încă legate în `src/main.js`/UI/trackerul de misiuni (PBI 331/332).

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-330` (commit `5ecf066b`); integrat în main (conflicte MISSIONS/ROADMAP rezolvate păstrând ambele secțiuni), `finish` → Done.
