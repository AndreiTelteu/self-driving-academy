---
id: "307"
title: "Explicații de decizie, cache-uri și fixture-uri de scenarii autonomie"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["302", "303", "304", "305", "306"]
owner: "orchestrator"
started_at: "2026-12-17T21:16:45.433Z"
completed_at: "2026-12-17T21:39:52.229Z"
---

# 307 Explicații de decizie, cache-uri și fixture-uri de scenarii autonomie

## Obiectiv

Fiecare decizie autonomă importantă poate fi explicată din motive și cantități reale, iar stack-ul are scenarii deterministe și negative reproductibile.

## Starea actuală și ce lipsește

- Implementează builderul de explicații imuabile și cache-ul mărginit per actor/tick.
- Adaugă fixture-uri scene-free pentru toate politicile și scenariile negative (context invalid, rută blocată, coadă, deadlock, semnal).
- Măsoară și documentează costul per decizie fără a bloca tick-ul.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 302 — Behavior FSM și recuperarea din blocaj; trebuie să fie Done înainte de începere.
- 303 — Cruise targets, following policy și control longitudinal; trebuie să fie Done înainte de începere.
- 304 — Control lateral și politică de schimbare a benzii; trebuie să fie Done înainte de începere.
- 305 — Politici de semafoare și STOP, cu dovezi de oprire; trebuie să fie Done înainte de începere.
- 306 — Priorități explicite, sidecar și politică de yield; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Explicația conține numai motive și chei consumate efectiv; cheile neimplementate sunt respinse.
- [x] `NO_DECISION` este raportat explicit când nu există decizie; nu se inventează un motiv.
- [x] Fixture-urile rulează determinist și acoperă cel puțin un caz pozitiv și un caz negativ pentru fiecare politică.
- [x] Bugetul de cost și memoria cache-ului sunt în limitele documentate.

## Verificare

- `npm test -- autonomy-scenarios`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Am implementat PBI 307 ca module pure CPU scene-free: `src/sim/autonomy/decision-explanation.js` (builder imuabil `055-decision-explanation-v1`, cost determinist în work units, cache mărginit per actor/tick cu `setActors` ≤110, `capture` strict crescător pe tick, `read`, `view` cu `NO_DECISION` explicit, `reset` pe epoch, `dispose` idempotent, stats și fereastră de cost de 600 mostre) și `src/sim/autonomy/scenarios.js` (raport determinist `056-auto-scenarios-v1` cu 22 scenarii pozitive, 26 cazuri negative și 6 mutation probes, oracole independente din formulele/tabelele publicate, cost în `summary.decisionCost`). Gate-ul de influențe folosește registry-ul de capabilități PBI 293: cele 24 chei V1 M sunt marcate `implemented: true` pentru că au consumatori reali PBI 303–306 (inclusiv `yield_time_gap`), iar cheile R rezervate precum `speed_delta_arterial` sunt respinse.

Verificări executate și rezultat: `npm test -- autonomy-scenarios` → 7/7 passed; `npm test` → 586/586 passed, 0 failed pe starea integrată; `node tools/verify.mjs` → All checks passed (10 pack-uri, 81 module); `npm run docs:map` → 81 module. Replay-ul scenariilor este byte-identic; costul observat max 787/2048 work units, cache observat ~1.21 MB / 4 MiB, fereastra 600 mostre / 9600 bytes ≤ 10240.

Fișiere și documente actualizate: `src/sim/autonomy/decision-explanation.js`, `src/sim/autonomy/scenarios.js`, `src/sim/parameters.js`, `tests/autonomy-scenarios.test.mjs`, `tests/parameters.test.mjs`, `tests/estimators.test.mjs`, `tests/evidence.test.mjs`, `Docs/AUTOPILOT.md`, `Docs/ARCHITECTURE.md`, `Docs/PARAMETERS.md`, `Docs/ROADMAP.md`, `Docs/TRAFFIC.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Wiring-ul live pentru actori/HUD și adaptorul live de reguli rămân planificate (PBI 310/311/347 etc.); `estimable` rămâne false până la wiring-ul live al pipeline-ului de evidence/learning.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-307` (commit `499b9c2d`); integrat în main (conflict ROADMAP rezolvat păstrând ambele secțiuni), `finish` → Done.
