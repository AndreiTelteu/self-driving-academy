---
id: "326"
title: "Ledger companie: costuri, profit, cash și P&L"
status: "Done"
phase: "C"
release: "V1"
priority: "P2"
module: "Economie și companie"
depends_on: ["323", "325"]
owner: "orchestrator"
started_at: "2026-12-18T13:39:16.727Z"
completed_at: "2026-12-18T14:12:23.648Z"
---

# 326 Ledger companie: costuri, profit, cash și P&L

## Obiectiv

Compania are un ledger separat de revenue cu costuri per cursă, costuri fixe lunare, profit, cash și pierdere neacoperită raportată.

## Starea actuală și ce lipsește

- Implementează intrări de cost imutabile per cursă și costuri fixe lunare, cu idempotență pe `rideId`/lună.
- Calculează `profit = revenue − netCost`, cash-ul cu podea la zero și pierderea neacoperită separat.
- Expune lunile, ajustările, totalele și refuzurile fără a rescrie istoricul.

## Context și plan

- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 323 — Tarife versionate, quote înghețat și decontare terminală; trebuie să fie Done înainte de începere.
- 325 — Bucket-uri KPI pe zi/lună, istoric și proiecții; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Două livrări ale aceleiași curse nu dublează costul sau profitul.
- [x] O lună fără curse are bucket real cu costuri fixe și profit negativ, nu `NO_DATA`.
- [x] Profitul negativ nu are nicio cale către XP sau profil.
- [x] Ajustările sunt semnate, explicite și legate de intrarea originală.

## Verificare

- `npm test -- company-finance`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Am implementat ledgerul separat de companie în `src/sim/company-finance.js`: program de costuri versionat (`costs-sda-v1`) cu linii imuabile per cursă pentru `ENERGY`, `MAINTENANCE`, `INCIDENT` și `SERVICE`, cheie idempotentă pe `rideId` (a doua livrare întoarce `DUPLICATE` și nu schimbă nimic), costuri fixe lunare `INSURANCE`/`SALARIES`/`LICENSES` aplicate o singură dată pe lună simulată, lunile fără curse fiind bucket-uri reale `AVAILABLE` cu profit negativ, nu `NO_DATA`. Venitul este copiat read-only din decontarea comercială acceptată; ledgerul nu importă și nu scrie ledgerul comercial, store-ul de review-uri, KPI, `PlayerProgress` sau profilul. Ajustările semnate explicite (inclusiv `SERVICE_NOT_DELIVERED` pentru anulare fără pasager) sunt legate de intrarea originală și nu rescriu istoricul; `netCost = grossCost + adjustments`, `profit = revenue − netCost`; cash-ul este limitat la zero cu pierderea neacoperită raportată separat; investițiile sunt ieșiri de numerar versionate separat și nu reduc profitul operațional. Contoarele structurale raportează `historyScans: 0`, `xpWrites: 0`, `economyWrites: 0` și `investmentWrites` doar pentru investiții; nu există nicio cale de la profit negativ la XP/profil/level. Citirile, snapshot/restore atomic verificat, reset/preserveStats/dispose și replay determinist sunt acoperite de 18 teste deterministe.

Verificări executate și rezultat: `npm test -- company-finance` → PASS 18/18; `npm test` → PASS 915/915 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 106 module, importuri/exporturi, globals interzise, referințe asset); `npm run docs:map` → PASS (106 module în `Docs/CODE_MAP.md`).

Fișiere și documente actualizate: `src/sim/company-finance.js` (nou), `tests/company-finance.test.mjs` (nou), `Docs/ECONOMY.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Modul pur de domeniu, neconectat încă în `src/main.js`, compoziția runtime, persistența durabilă sau panourile UI. Evoluția companiei (niveluri, oferte, upgrade-uri, modifier-e) rămâne planificată. Tarifele implicite sunt calibrare provizorie versionată, nu valori confirmate de piață; costurile fixe lunare necesită apeluri explicite `applyFixedCosts` pe lună simulată, nu sunt aplicate automat de `recordRideCost`.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-326` (commit `b5e012a6`); integrat în main, `finish` → Done.
