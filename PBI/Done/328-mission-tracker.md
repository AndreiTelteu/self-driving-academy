---
id: "328"
title: "Schema misiunii, tracker, FSM și idempotență"
status: "Done"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["289", "291", "292", "296"]
owner: "orchestrator"
started_at: "2026-12-17T19:56:42.119Z"
completed_at: "2026-12-17T20:29:38.259Z"
---

# 328 Schema misiunii, tracker, FSM și idempotență

## Obiectiv

Există un tracker pur de misiuni cu definiții versionate, instanțe, obiective, ferestre în tick-uri, buget de incidente și idempotență mărginită.

## Starea actuală și ce lipsește

- Implementează schema definiției/instanței, stările `ACTIVE/COMPLETED/FAILED`, motivele de închidere și vocabularul de obiective.
- Implementează ferestrele în tick-uri autoritare, bugetul de incidente, replay-ul și identitățile de încercare.
- Implementează registrele mărginite de evenimente și recompense și snapshot/restore verificat.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 289 — Event bus validat și scheduler pe tick fix; trebuie să fie Done înainte de începere.
- 291 — Telemetrie pe tick, segmente, filtre de artefacte și normalizare; trebuie să fie Done înainte de începere.
- 292 — Registru de oportunități, denominatori și ferestre de eligibilitate; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Obiectivele sunt calculate numai din evenimente validate/tick-uri, nu din HUD sau din scoruri trimise de apelant.
- [x] Evenimentele duplicate sunt `DUPLICATE` și nu schimbă progresul; evenimentele după expirare nu completează.
- [x] Recompensele sunt idempotente și nu se acordă de două ori la reluare.
- [x] Trackerul nu depinde de DOM, renderer, ceas de perete sau `Math.random`.

## Verificare

- `npm test -- missions`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat trackerul pur de misiuni în `src/sim/missions.js`: definiții versionate cu schemă închisă și normalizare, instanțe cu identitate stabilă `missionInstanceId(namespace, missionId, attempt)` și stări `ACTIVE`/`COMPLETED`/`FAILED`, motive de închidere închise (`EVALUATION_WINDOW_EXPIRED`, `INCIDENT_BUDGET_EXCEEDED`, `SCENARIO_RESET`, `PLAYER_ABANDONED`), vocabularul complet al celor 8 tipuri de obiective calculate exclusiv din evenimente validate și tick-uri (`DROPOFFS`, `MANUAL_DROPOFFS`, `CLEAN_DROPOFFS`, `LEARNING_ACTIVATIONS`, `DISTINCT_PROFILE_VERSIONS`, `FULL_STOPS`, `LANE_CHANGES`, `LEADER_ACQUIRED`), ferestre autoritare în tick-uri prin `advance(tick)`, buget de incidente din evenimente `COLLISION` reale, replay/attempt identities (maxim 8 încercări, 16 instanțe active, 64 reținute, 16 event ID-uri recente per instanță), registru mărginit de identități de eveniment (8192 identități / 1.048.576 unități UTF-16; duplicatul returnează `DUPLICATE` fără progres, reutilizarea conflictuală `EVENT_ID_CONFLICT`) și registru idempotent de recompense `missionRewardId(...)` (4096 identități, acordare cel mult o dată, păstrat la `reset` și `restore`), plus snapshot/restore verificat atomic (digest catalog, identitate, versiune definiție, numerotare continuă a încercărilor, obiective/progres, registre și cronologie tick-uri; snapshot-urile falsificate, cu încercări sărite sau tick-uri vechi sunt respinse). Modulul este pur: fără DOM, renderer, ceas de perete, timere sau `Math.random`.

Verificări executate și rezultat: `npm test -- missions` → 21/21 teste trecute; `npm test` → 425/425 teste trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 62 module, importuri/exporturi, fără globals interzise, referințe de active valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (62 module).

Fișiere și documente actualizate: `src/sim/missions.js` (nou), `tests/missions.test.mjs` (nou), `Docs/MISSIONS.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/CODE_MAP.md` (regenerat).

Limitări sau follow-up: Fără limitări funcționale în scope-ul PBI 328; modulul pur nu este încă legat în `src/main.js`/UI/persistență, conform scope-ului. Consumatorii planificați rămân PBI 329 (settlement recompense/XP/deblocări), 330/331 (evaluatori specializați), 332 (campanie/tutorial), 333 (daily), 334/335 (provocări), 350 (panouri), 340/342 (checkpoint/`.sdasave`) și 357 (V2). Registrul de identități de eveniment evacuează FIFO cele mai vechi identități la depășirea limitelor; registrul de recompense refuză închis la capacitate pentru a nu pierde niciodată idempotența recompenselor.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-328` (commit `1aca15cf`); integrat în main (conflict ROADMAP rezolvat păstrând ambele rânduri), `finish` → Done.
