---
id: "333"
title: "Trei misiuni zilnice, calendar local și recompense idempotente"
status: "Done"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["328", "329", "330", "331"]
owner: "orchestrator"
started_at: "2026-12-17T23:00:48.433Z"
completed_at: "2026-12-17T23:23:03.211Z"
---

# 333 Trei misiuni zilnice, calendar local și recompense idempotente

## Obiectiv

Fiecare zi calendaristică reală generează exact trei misiuni zilnice deterministe, dintre care cel puțin una fără learning, cu expirare și recompense idempotente.

## Starea actuală și ce lipsește

- Implementează generatorul determinist pe `(playerId, date, versions)` cu fus orar fix și suport pentru zile DST de 23/24/25 ore.
- Implementează cele trei misiuni, cel puțin una `MANUAL` și fallback-uri realizabile.
- Implementează expirarea la granița zilei, fără XP offline/backlog și fără re-randare la reload.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.
- 330 — Evaluatori specializați I: confort, urmărire și semafoare/STOP; trebuie să fie Done înainte de începere.
- 331 — Evaluatori specializați II: orașul te copiază, schimbarea obiceiului și provocarea flotei; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Aceeași zi și versiuni produc exact aceleași trei misiuni, fără re-randare la reload sau schimbare de stil.
- [x] Cel puțin una dintre misiuni este jucabilă în `MANUAL` fără learning.
- [x] O misiune incompletă expiră la graniță și nu produce XP offline.
- [x] Rollback-ul de ceas nu deschide o recompensă nouă; recompensele sunt idempotente.

## Verificare

- `npm test -- daily`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementată fundația pură pentru misiunile zilnice în `src/sim/daily.js` (PBI 333): calendar cu fus orar IANA explicit și zile DST de 23/24/25 h, generator determinist pentru exact trei misiuni pe `(playerId, dailyDate, generatorVersion, templateCatalogVersion)`, garanție pentru cel puțin o misiune jucabilă în `MANUAL` fără learning, snapshot de capabilități și fallback-uri realizabile, catalog implicit `daily-catalog-v1` cu șase familii inclusiv cele trei șabloane din `CHALLENGE_DAILY_BRIDGE`, progres pe evenimente și agregate partajate (rating/confort/fleet review), ferestre și buget de incidente, expirare la granița zilei fără XP offline/backlog, reguli pentru rollback/forward jump, recompense idempotente prin `dailyRewardId` integrate cu PBI 329 și snapshot/restore verificat și limitat. Setul generat este imuabil și nu se re-randează la reload sau schimbare de capabilități/stil; diferențele sunt raportate în `capabilityDrift`.

Verificări executate și rezultat: `npm test -- daily` → 23/23 teste trecute (22 noi + 1 test daily bridge din `challenge-catalog`); `npm test` → 649/649 teste trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 87 module, importuri/exporturi, fără globals interzise, referințe asset); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (87 module); `git diff --check` → curat (doar avertismente LF/CRLF).

Fișiere și documente actualizate: `src/sim/daily.js`, `tests/daily.test.mjs`, `Docs/MISSIONS.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/PERSISTENCE.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Doar fundația domeniului pur; panoul de misiuni zilnice și wiring-ul live în `src/main.js` rămân planificate (ex. PBI 350), iar persistarea durabilă a rândurilor zilnice în IndexedDB/savefile rămâne planificată (PBI 340/342). Nu s-a rulat smoke test în browser deoarece nu au fost modificate UI sau compoziția live.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-333` (commit `633834a9`); integrat în main (merge curat), `finish` → Done.
