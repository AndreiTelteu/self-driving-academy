---
id: "357"
title: "Provocări V2: 15 șabloane extinse și catalog compus"
status: "Done"
phase: "G"
release: "V2"
priority: "P3"
module: "Extensii V2"
depends_on: ["335", "336", "350", "355", "356"]
owner: "orchestrator"
started_at: "2026-12-19T19:56:10.273Z"
completed_at: "2026-12-20T00:35:25.542Z"
---

# 357 Provocări V2: 15 șabloane extinse și catalog compus

## Obiectiv

Catalogul de provocări se extinde cu 15 șabloane V2 (pietoni, rutare, semnale, pericole, serviciu), integrate în directorul și panoul existent.

## Starea actuală și ce lipsește

- Adaugă câte trei șabloane pentru fiecare familie V2, cu chei/unități reale și praguri derivate.
- Compune catalogul 12+15=27 fără coliziuni de ID și cu preflight fail-closed.
- Integrează șabloanele în director, experiență, recompense, recorduri și panoul de provocări.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 335 — Director de provocări: oferte, viață, recorduri, retry și reacții; trebuie să fie Done înainte de începere.
- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.
- 350 — Panouri pentru campanie, tutorial, zilnice, progres și provocări; trebuie să fie Done înainte de începere.
- 355 — Catalogul V2: 56 chei R, migrare V1→V2 și rollback; trebuie să fie Done înainte de începere.
- 356 — Contexte V2 extinse: pietoni, pericole, rutare și opriri de serviciu; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Toate cele 15 șabloane validează și au evaluatori puri; un șablon cu unitate greșită este respins.
- [x] Catalogul compus păstrează șabloanele V1 și identitatea recompenselor/recordurilor.
- [x] Cheile V2 neacoperite de provocări sunt raportate explicit, nu ascunse.
- [x] Directorul și panoul funcționează fără duplicate și fără XP pierdut.

## Verificare

- `npm test -- v2-challenges`
- `node tools/verify.mjs`
- probe browser provocări V2

## Dovezi de finalizare

Rezultat implementare: Am implementat 15 șabloane V2 în `src/sim/challenges-v2.js` (câte trei pentru familiile `pedestrians`, `routing`, `signals`, `hazards`, `service`), fiecare cu o cheie R reală din cele 32 acoperite de PBI 356, cu validare a unității/default-ului/range-ului din catalogul `parameters-v2`, praguri derivate din cheie/unitate, evaluatori puri deterministi peste observații închise și refuzuri fail-closed pentru unitate greșită/cheie necunoscută/cheie V1 sau neacoperită/capabilitate walking-V3/versiune/câmpuri `score`/`yield` furnizate de apelant. Am extins `src/sim/challenges.js` cu vocabularul V2, dispatch-ul evaluatorilor, observațiile închise, evaluatorii puri de prag/fracție, prerechizitele `PARAMETER_KEY:` și validarea schema/unitate/cheie păstrând neschimbate cele cinci importuri și vocabularul/catalogul V1, precum și `src/sim/challenge-director.js` cu suport `parameterKeys` și proiecția read-model cu 27 șabloane. Catalogul compus `COMPOSED_CHALLENGE_CATALOG` (`challenge-catalog-composed-v1`) unifică 12 V1 + 15 V2 = 27 șabloane fără coliziuni de ID/titlu/semnătură, păstrând canonic șabloanele V1, politica de recompense, cheile de recompensă familie/zi și cheile de record; raportul `V2_CHALLENGE_KEY_COVERAGE` declară explicit toate cele 56 chei R: exact 15 `CHALLENGE_COVERED` cu proveniență de șablon și restul 41 `NOT_YET_COVERED`/`NO_V2_CHALLENGE_TEMPLATE` (inclusiv 17 din cele 32 de chei de context și toate cele 24 neconsumate), iar registrul de capabilități/estimare V2 rămâne neschimbat. `src/main.js` compune catalogul compus în director/checkpoint/savefile, adaugă capabilitățile de context V2 și cheile acoperite în lumea provocărilor, expune sub `?test` handle-ul read-only `sim.v2Challenges` și rutează `sim.savefile.readSavefile` prin validatorii de slot ai host-ului; `src/ui/missions-panel.js` deduplică și afișează toate cele 27 de șabloane cu metadate de familie/obiectiv/prag. Fluxul real offer/accept/duplicat/complete/reward/record pentru provocările V2 folosește aceeași viață a directorului, politică de recompense și recorduri, fără nicio cale de debit/pierdere XP. Am adăugat 10 teste deterministe și proba browser `tools/probe-v2-challenges.mjs`.

Verificări executate și rezultat: `npm test -- v2-challenges` → PASS 10/10; `npm test` → PASS 1138/1138 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 129 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (129 module în `Docs/CODE_MAP.md`); `npm run test:smoke` → PASS (primul cadru atins, `artifacts/smoke.png`); `node tools/probe-v2-challenges.mjs` → PASS (27 șabloane unice 12+15, 11 familii, 15 chei acoperite/41 neacoperite, dialog F4 cu 27 rânduri unice, flux real V2 offer/accept/duplicat/complete/reward/record, `UNIT_MISMATCH`, preflight `PARAMETER_KEY_UNAVAILABLE`, refuz afișat în panou, focus trap/Escape/closed zero reads, zero listener-e globale, zero console errors); probe browser secvențial pe starea integrată → PASS: `probe-missions-ui`, `probe-savefile`, `probe-persistence-ui`; celelalte probe existente au trecut pe ramura PBI.

Fișiere și documente actualizate: `src/sim/challenges-v2.js`, `tests/v2-challenges.test.mjs`, `tools/probe-v2-challenges.mjs` (noi); `src/sim/challenges.js`, `src/sim/challenge-director.js`, `src/ui/missions-panel.js`, `src/main.js`, `Docs/MISSIONS.md`, `Docs/PARAMETERS.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Producătorii live la 120 Hz ai faptelor de observație pentru provocările V2 din jocul real (dincolo de faptele deterministe din teste/probe) rămân planificați. Estimatorii/evidențele/learning pentru cheile R, wiring-ul runtime V2 de profil/persistență și feedback-ul 3D/HUD pentru provocări rămân planificate. Doar 15 din cele 56 chei R (15 din cele 32 de chei cu consumator de context PBI 356) sunt acoperite de provocări; restul 41 sunt raportate explicit ca neacoperite. Nu s-a adăugat nicio capabilitate V3/walking sau dependență de catalog.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-19: Claim → In Progress; prima delegare a eșuat din cauza unei erori de rețea (`ENOTFOUND opencode.ai`) înainte de orice modificare; reluată cu succes r2 în worktree `pbi-357` (commit `24de3506`, ramură actualizată la main cu conflicte docs/main.js rezolvate). Integrat pe 2026-12-20, verificat pe starea integrată, `finish` → Done.
