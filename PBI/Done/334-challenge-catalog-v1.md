---
id: "334"
title: "Catalogul V1 de provocări: 12 șabloane și evaluatori puri"
status: "Done"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["328", "329"]
owner: "orchestrator"
started_at: "2026-12-17T20:54:27.402Z"
completed_at: "2026-12-17T21:13:41.531Z"
---

# 334 Catalogul V1 de provocări: 12 șabloane și evaluatori puri

## Obiectiv

Există 12 șabloane de provocări în 6 familii, fiecare cu premise, criterii, evaluator pur și validare fail-closed.

## Starea actuală și ce lipsește

- Implementează catalogul celor 12 șabloane și vocabularul de obiective.
- Implementează evaluatori puri pentru fiecare șablon și validarea pragmatică a cataloagelor.
- Asigură fezabilitate în prealabil, zone accesibile și refuzuri numite.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/TAXI.md](../../Docs/TAXI.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Toate cele 12 șabloane validează și au evaluator pur determinist.
- [x] Un șablon fără capabilitatea necesară sau cu obiectiv imposibil este exclus înainte de ofertă.
- [x] Evaluatorii nu folosesc HUD, renderer, timp real sau câmpuri inventate.
- [x] Fiecare șablon are cel puțin un caz pozitiv și unul negativ în teste.

## Verificare

- `npm test -- challenge-catalog`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat modulul pur `src/sim/challenges.js` cu catalogul V1 validat `V1_CHALLENGE_CATALOG` (12 șabloane în 6 familii documentate, titluri și semnături de obiectiv unice), vocabularul închis de obiective/zone/capabilități/observații și constanta `CHALLENGE_DAILY_BRIDGE` (`challenge-daily-bridge-v1`). Au fost implementate validarea fail-closed pentru șabloane, cataloage, planuri și observații (evaluator necunoscut/necorespunzător, tip de zonă incompatibil, plan de rută lipsă/scurt, țintă peste capacitatea zonelor, deadline în afara ferestrei 1–4 minute, praguri de confort mai laxe decât sursa, praguri de drift sub pragul anti-exploatare, retry cu reutilizare de identitate sau XP, dialog lipsă/nelinkuit/angajamente de publicare externă, capabilități pietoni/mers, demolări în Academy, duplicate), planificarea deterministă `planChallengeAttempt`, preflight-ul `preflightChallenge` cu motive închise și lacune numite (`SESSION:`, `CONTROL:`, `VEHICLE_CLASS:`, `ZONE:`, `CAPABILITY:`, `LEARNING_KEY:`, `CAMPAIGN:`), evaluatorii puri `evaluateChallenge` cu verdicte înghețate, explicații legate de observații reale și amprente independente de ordinea listelor, plus `composeChallengeCatalogs` pentru compoziția fără coliziuni de ID.

Verificări executate și rezultat: `npm test -- challenge-catalog` → 43 teste, 43 trecute, 0 eșuate; `npm test` → 555 teste, 555 trecute, 0 eșuate pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri conforme cu manifestul, 76 module parsate cu importuri rezolvate, fără globale implicite, referințe de asset-uri rezolvate); `npm run docs:map` → `Docs/CODE_MAP.md: 76 modules`.

Fișiere și documente actualizate: `src/sim/challenges.js`, `tests/challenge-catalog.test.mjs`, `Docs/ARCHITECTURE.md`, `Docs/MISSIONS.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Sunt acoperite catalogul, evaluatorii puri, planificarea, validarea și preflight-ul; directorul de provocări (oferte, ciclu de viață, recorduri, recompense, retry, reacții), panourile și cablarea live rămân în PBI 335/357. Șabloanele cu zone semantice specifice necesită descriptori de zonă tipizați furnizați de apelant; adaptorul implicit al zonelor de serviciu expune doar zone `SERVICE`.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-334` (commit `bcd6f670`); integrat în main (conflicte MISSIONS/ROADMAP combinate), `finish` → Done.
