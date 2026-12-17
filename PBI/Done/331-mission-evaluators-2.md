---
id: "331"
title: "Evaluatori specializați II: orașul te copiază, schimbarea obiceiului și provocarea flotei"
status: "Done"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["296", "297", "299", "310", "328"]
owner: "orchestrator"
started_at: "2026-12-17T22:17:01.742Z"
completed_at: "2026-12-17T23:00:22.521Z"
---

# 331 Evaluatori specializați II: orașul te copiază, schimbarea obiceiului și provocarea flotei

## Obiectiv

Misiunile avansate pot evalua propagarea stilului în flotă, schimbarea unui obicei și obiectivele de serviciu ale flotei exclusiv din fapte.

## Starea actuală și ce lipsește

- Implementează evaluatorul de copiere a orașului din activări reale de profil și efecte observate.
- Implementează evaluatorul de schimbare a obiceiului din comparații versionate și episoade repetate.
- Implementează evaluatorul provocării flotei cu buget de incidente și obiective de serviciu.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- [Docs/FLEET.md](../../Docs/FLEET.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 297 — Worker serial, coadă de joburi și bucla live de learning; trebuie să fie Done înainte de începere.
- 299 — Metrici de comportament, confort, serviciu și adaptoare KPI; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Evaluatorii nu declară succes fără activare/observație reală și nu folosesc date din afara simulării.
- [x] O schimbare de profil sau un reset de epoch invalidează dovezile incompatibile.
- [x] Obiectivele de flotă acoperă toți actorii relevanți, nu doar cei vizibili.
- [x] Evaluatorii nu modifică profilul, XP-ul sau flota.

## Verificare

- `npm test -- mission-evaluators-2`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementați evaluatorii puri specializați pentru §4.4–4.6 în `src/sim/missions/`: `city-objective.js` (`city-objective-v1` — flota completă, acoperire `complete: true`/`omittedVehicles: 0`, expunere din `totalCostSeconds` separat vizibil/invizibil, fidelitate `EXACT`/`PARTIAL`/`NONE` separat de consecințe `CLEAN`/`HARMFUL`/`NO_SERVICE`, poartă `NO_RIDES`, refuzuri pentru profil/versiune/epoch/activare/ascundere de vehicule sau curse), `habit-objective.js` (`habit-objective-v1` — istoric real de versiuni imuabile cu checksum verificat, politica `HABIT_POLICY` 3/2 cu contradicție absorbită și inversare după două contradicții consecutive, `REPLACED`/`BUILDING`/`NO_DEMONSTRATIONS`/`REJECTED` și coduri de refuz închise) și `fleet-challenge-objective.js` (`fleet-objective-v1` — briefing imuabil `BEFORE_START` cu digest, fereastră 120 Hz și ținte pe dificultate EASY 2/NORMAL 3/HARD 4, serviciu/comfort/fidelitate/incidente fără compensare, `ALL_DIMENSIONS_WITHIN_BUDGET`, buget de incidente deduplicat pe `eventId`, `fleetMissionGate`). Toate rezultatele sunt înghețate, deterministe, read-only structural (`profileWrites: 0`, `learningJobs: 0`, `xpWrites: 0`, `fleetWrites: 0`), refuză câmpurile style/HUD/camera și leagă `observationLinks` doar la fapte reale consumate.

Verificări executate și rezultat: `npm test -- mission-evaluators-2` → 16 teste, 16 pass, 0 fail, 0 skipped; `npm test` → 610 teste, 610 pass, 0 fail, 0 skipped pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 85 module, fără globale interzise, referințe de asset valide); `npm run docs:map` → 85 module regenerate.

Fișiere și documente actualizate: `src/sim/missions/city-objective.js`, `src/sim/missions/habit-objective.js`, `src/sim/missions/fleet-challenge-objective.js`, `tests/mission-evaluators-2.test.mjs`, `Docs/MISSIONS.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Fără limitări funcționale în scope-ul PBI 331; modulele pure nu sunt încă legate în `src/main.js`, UI sau trackerul de misiuni (conectarea live rămâne PBI 332).

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-331` (commit `3a4280c8`); integrat în main (merge curat), `finish` → Done.
