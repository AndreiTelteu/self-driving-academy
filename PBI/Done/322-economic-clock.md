---
id: "322"
title: "Ceas economic simulat, zi/lună și epoch-uri"
status: "Done"
phase: "C"
release: "V1"
priority: "P2"
module: "Economie și companie"
depends_on: ["289", "316"]
owner: "orchestrator"
started_at: "2026-12-18T11:00:10.000Z"
completed_at: "2026-12-18T11:18:52.000Z"
---

# 322 Ceas economic simulat, zi/lună și epoch-uri

## Obiectiv

Economia are un ceas simulat deterministic (1.200 s/zi, 30 zile/lună), oprit de pauză/focus și fără venit offline.

## Starea actuală și ce lipsește

- Implementează ceasul, tranzițiile de zi/lună, pauza/focus și epoch-urile economice.
- Separă resetul de ledger de deschiderea unui epoch nou și păstrează istoricul după resetul de sesiune.
- Expune tick-ul și data curentă fără `Date` pentru logica de joc.

## Context și plan

- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 289 — Event bus validat și scheduler pe tick fix; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Un anumit număr de tick-uri active avansează exact ziua/luna; pauza/focus-ul nu avansează ceasul.
- [x] Offline/reload nu produce venit, review-uri sau timp creditat.
- [x] Resetul de epoch păstrează istoricul, iar resetul complet este explicit și separat.
- [x] Nu există `Math.random` sau ceas de perete în deciziile economice.

## Verificare

- `npm test -- economy-clock`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat modulul pur determinist `src/sim/economy-clock.js` (PBI 322): ceas economic simulat cu configurație versionată (`economy-clock-v1`, 120 Hz fix, zi = 1.200 s = 144.000 tick-uri, lună = 30 zile = 4.320.000 tick-uri), tranziții exacte de zi/lună cu evenimente închise `DAY_ROLLOVER`/`MONTH_ROLLOVER`/`EPOCH_OPENED`, porți de suspendare pentru pauză/focus/visibilitate/offline/panou care nu avansează ceasul și nu produc catch-up, fără creditare offline/reload, epoch-uri de raportare cu istoric păstrat (`openEpoch` pentru `SESSION_RETURN`/`EXPLICIT_RESET`), serie nouă de raportare la schimbarea configurației (`reconfigure` → `CLOCK_CONFIG_CHANGE`), reset complet de nivel jos explicit și separat (`reset`), snapshot/restore verificat și mărginit, plus helper-e pure pentru citirea tick-ului/datei și a intervalelor de zi/lună fără ceas de perete sau `Math.random`.

Verificări executate și rezultat: `npm test -- economy-clock` → 16 teste trecute, 0 eșuate; `npm test` → 726 teste trecute, 0 eșuate pe starea integrată; `node tools/verify.mjs` → `All checks passed` (10 pack-uri conforme, 92 module parsează/importurile se rezolvă, fără globals implicite, referințele de asset se rezolvă); `npm run docs:map` → `Docs/CODE_MAP.md: 92 modules`.

Fișiere și documente actualizate: `src/sim/economy-clock.js` (nou), `tests/economy-clock.test.mjs` (nou), `Docs/CODE_MAP.md` (regenerat), `Docs/ECONOMY.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/PERSISTENCE.md`, `Docs/README.md`.

Limitări sau follow-up: Modulul este pur și nu este încă conectat în `src/main.js`/`src/core/runtime.js`; tarifele/decontarea, recenziile, bucket-urile KPI, compania și wiring-ul de checkpoint/UI rămân PBI-uri ulterioare dependente de acest contract.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-322` (commit `a11d4129`); integrat în main (merge curat), `finish` → Done.
