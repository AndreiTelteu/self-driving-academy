---
id: "329"
title: "Recompense, deblocări, XP fără pierdere și nivelul jucătorului"
status: "Done"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["289", "290", "328"]
owner: "orchestrator"
started_at: "2026-12-17T20:29:58.458Z"
completed_at: "2026-12-17T20:54:04.376Z"
---

# 329 Recompense, deblocări, XP fără pierdere și nivelul jucătorului

## Obiectiv

Progresul jucătorului folosește un ledger XP fracționar idempotent, fără debite, cu niveluri versionate și timp activ creditat numai din fapte reale.

## Starea actuală și ce lipsește

- Implementează `PlayerProgress` cu sold XP fracționar, surse idempotente și niveluri versionate.
- Implementează timpul activ cu excluderi pentru pauză, focus pierdut, AFK, offline, Chaos și replay.
- Implementează recompensele misiunilor, deblocările aditive și refuzul oricărei operații care scade XP sau nivelul.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PRODUCT.md](../../Docs/PRODUCT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 289 — Event bus validat și scheduler pe tick fix; trebuie să fie Done înainte de începere.
- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Soldul XP este exact suma intrărilor; nicio operație nu poate scădea soldul sau nivelul.
- [x] Aceeași sursă de recompensă nu este creditată de două ori.
- [x] Pauza, focus pierdut, offline și Chaos nu credită XP; reluarea nu recuperează timpul pierdut.
- [x] Deblocările nu blochează accesul la taxiurile/mașinile existente.

## Verificare

- `npm test -- progress`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementată fundația pură de progres în `src/sim/progress.js` (`tests/progress.test.mjs`): `PlayerProgress` cu ledger XP fracționar exact în micro-XP (1 XP = 1.000.000 micro-XP), identitate idempotentă `xpEntryId(playerId, causeType, causeId)`, sold egal cu suma intrărilor și sold curent verificat pe fiecare intrare, niveluri versionate (`xp-levels-v1`: nivel 2 = 100 XP, nivel 3 = 300 XP, nivel 50 = 122.500 XP) și refuz al oricărei operații care ar scădea XP/nivelul (`NEGATIVE_AMOUNT`, `XP_REGRESSION`, `LEVEL_REGRESSION`, `LEDGER_DIVERGED`, `STALE_CURSOR`). Implementat timpul activ numai din fapte reale: fereastră `[startedAtMs, endedAtMs)`, input real monoton prin `recordInput`, carry fracționar exact (`microXpForMs`), excluderi închise `PAUSED`, `NOT_FOCUSED`, `BACKGROUND`, `AFK`, `OUTSIDE_ACADEMY` (inclusiv `CHAOS`/`HAOS`/`REPLAY`/`EXPERIMENT`), cursor avansat și fereastră înregistrată astfel încât timpul pierdut să nu poată fi recuperat, goluri numărate ca `unobservedMs`/`unobservedGaps`/`offlineGaps`. Implementat `createMissionRewards` (schema `mission-rewards-v1`) cu `settle`, `recordAttemptFailure`, `resetMission`, `progress`, `unlocks`, `rewards`, identități `missionRewardId`, decontare idempotentă (`COMPLETION_ALREADY_SETTLED`, `NO_REWARD`/`REWARD_ALREADY_GRANTED`), deblocări aditive cu capabilități de bază mereu primele (`revoked: 0`, `blockedTaxis: 0`), limite fixe (32 misiuni, 8 încercări, 256 completări, 256 recompense, 128 capabilități, 70 vehicule) și snapshot/restore verificat pentru ambele (`parsePlayerProgress`, `validatePlayerProgressSnapshot`, `validateMissionRewardsSnapshot`). Modulul este pur determinist: fără `Date`, `performance`, DOM, renderer, timere sau `Math.random`.

Verificări executate și rezultat: `npm test -- progress` → 24 teste selectate (20 noi în `progress.test.mjs` + 4 potriviri de nume în alte suite), 24 trecute, 0 eșuate; `npm test` → 497 teste, 497 trecute, 0 eșuate pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 71 module, fără globale interzise, referințe asset valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat pentru 71 module.

Fișiere și documente actualizate: `src/sim/progress.js` (nou), `tests/progress.test.mjs` (nou), `Docs/MISSIONS.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modul pur de domeniu, fără cablare live în `src/main.js`/runtime/listeners/UI/persistență. Campania/tutorialul, generatorul zilnic, directorul de provocări, panourile și checkpoint-urile/autosave rămân planificate în PBI-urile dependente (332–335, 340, 350 etc.). Sumele de recompensă rămân valori autorate/calibrare, fără calibrare live declarată.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-329` (commit `570040f5`); integrat în main (conflict ARCHITECTURE rezolvat păstrând ambele secțiuni), `finish` → Done.
