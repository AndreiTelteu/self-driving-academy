---
id: "352"
title: "Recuperare, reset lume și restore stil ca operații separate"
status: "Done"
phase: "F"
release: "V1"
priority: "P2"
module: "Haos și conținut"
depends_on: ["290", "296", "310", "316", "321", "340", "351"]
owner: "orchestrator"
started_at: "2026-12-19T18:43:53.553Z"
completed_at: "2026-12-19T19:18:58.719Z"
---

# 352 Recuperare, reset lume și restore stil ca operații separate

## Obiectiv

Recuperarea vehiculului, resetul lumii cu păstrarea stilului și restaurarea stilului sunt trei operații distincte, sigure și idempotente.

## Starea actuală și ce lipsește

- Implementează `R` ca recuperare a unui vehicul la un punct sigur validat, fără teleport arbitrar.
- Implementează „Fresh city, keep style” cu închiderea activităților și checkpoint durabil înainte de commit.
- Implementează restore style prin bariera de epoch, fără repararea lumii și fără modificarea progresului.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 321 — Compunerea curselor live, preluare/manual și continuitate; trebuie să fie Done înainte de începere.
- 340 — Checkpoint-uri coerente, capture/restore și autosave la tick; trebuie să fie Done înainte de începere.
- 351 — Sesiuni ACADEMY/CHAOS, izolare și copiere profil/checkpoint; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] `R` cu pasager termină cursa o singură dată ca `FAILED/RECOVERED_WITH_PASSENGER`, revenue zero; un al doilea `R` nu face nimic.
- [x] Resetul păstrează profilul, XP-ul, zilnicele și recompensele, dar nu completează misiuni și nu inventează venit.
- [x] Un reset eșuat păstrează checkpoint-ul și lumea anterioară; repetarea este idempotentă.
- [x] Restore style schimbă doar profilul activ și nu repară lumea.

## Verificare

- `npm test -- recovery-reset`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Am implementat operațiile separate pure deterministe în `src/core/session-operations.js` (`createRecoveryOperation`, `createWorldResetOperation`, `createStyleRestoreOperation`, `createSessionOperations`) peste porturile reale de domeniu: recuperare cu punct sigur validat zero coliziuni (`NO_SAFE_POINT` pentru lipsă/ocupat/nevalidat, refuz al câmpurilor de teleport arbitrar), un singur vehicul controlat mutat la granița aceluiași tick cu `movementTicks: 0`, fără atingerea celorlalte vehicule/incident/progres/profil; în Academy o cursă cu pasager se închide o singură dată prin FSM-ul real + settlement ledger + review store ca `FAILED`/`RECOVERED_WITH_PASSENGER` cu venit net zero și o singură aplicare service/review, al doilea `R` este `IDEMPOTENT` fără efecte, iar o cursă fără pasager fezabilă rămâne activă/revendicată; retragerea de XP prin port este refuzată `XP_WITHDRAWN`, iar orice mutație de progres/recompensă `PROGRESS_MUTATED`. Resetul „Fresh city, keep style” pregătește/stagează fără mutație live, scrie checkpoint-ul durabil `SCENARIO_RESET` înainte de activarea lumii prin serviciul real PBI 340, închide o singură dată segmentele/cursele/provocările active cu `SCENARIO_RESET` (am adăugat motivul în vocabularul `src/sim/segments.js`), invalidează job-urile cu `WORLD_RESET`, incrementează epoch-urile world/learning/economy, pornește pauzat/`AUTO` cu input curățat, păstrează profilul cu dovezi, preferințele, XP/nivelul, zilnicele, recompensele, progresul de campanie/misiuni și seria economică anterioară, deschide o serie nouă explicită și marchează discontinuitatea de replay; eșecul de pregătire/commit (`beforeCommit`) păstrează checkpoint-ul/lumea/epoch-urile/job-urile anterioare și permite retry, repetarea la același tick este idempotentă cu zero efecte. Restore style apelează exclusiv bariera reală PBI 296: primul apel `PENDING`/`TICK_NOT_REACHED` fără scrieri, commit `COMMITTED` cu o rotație `learningEpoch`, o închidere/deschidere de segment `PROFILE_CHANGE`, anularea job-urilor din generația veche și o activare publicată, `ALREADY_ACTIVE` fără a doua barieră, refuzurile de profil străin/lipsă/`CHANGE_PENDING` fără scrieri, rezultatele târzii din generația veche refuzate (`STALE_GENERATION`/`LATE_RESULT`), iar pozițiile lumii/decorul/economia/progresul/XP-ul/zilnicele/campania/versiunile imuabile rămân neschimbate. Contoarele structurale de side-effect verifică separarea: recovery nu resetează lumea/segmente/challenges/checkpoint-uri, reset nu scrie profil/XP/recompense/misiuni, style restore nu scrie lume/vehicule/decor/economie/progres/XP/zilnice/recompense. Am adăugat 13 teste deterministe peste contractele reale.

Verificări executate și rezultat: `npm test -- recovery-reset` → PASS 13/13; `npm test` → PASS 1071/1071 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 121 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (121 module în `Docs/CODE_MAP.md`). PBI-ul nu modifică runtime/UI, deci nu s-a rulat smoke/browser probe.

Fișiere și documente actualizate: `src/core/session-operations.js`, `tests/recovery-reset.test.mjs` (noi); `src/sim/segments.js`, `Docs/MISSIONS.md`, `Docs/PERSISTENCE.md`, `Docs/PROFILES.md`, `Docs/TAXI.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Modul pur de compoziție/servicii peste porturi injectate; `src/main.js`, UI/dialogul de reset, dialogul de primă intrare Chaos și persistența durabilă a pointer-ului de activare rămân planificate (PBI 353/integrare release). Închiderea efectivă a activităților la reset este executată de portul injectat `resetPort` (testele compun segment ledger real, ride FSM + tarif/ledger/reviews, challenge director, economy clock, job-uri și serviciul PBI 340); modulul deține ordinea de staging, checkpoint-ul durabil înainte de commit-ul lumii, semantica epoch/late-result, validarea, contoarele de guard și idempotența. `SCENARIO_RESET` a fost adăugat în vocabularul de motive de închidere din `src/sim/segments.js`; motivele de segment deținute de modes au rămas neschimbate.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-19: Claim → In Progress; implementat și verificat în worktree `pbi-352` (commit `a0f04434`); integrat în main (conflicte ARCHITECTURE/ROADMAP combinate cu PBI 342/351/355), verificat pe starea integrată, `finish` → Done.
