---
id: "326"
title: "Ledger companie: costuri, profit, cash și P&L"
status: "To Do"
phase: "C"
release: "V1"
priority: "P2"
module: "Economie și companie"
depends_on: ["323", "325"]
owner: null
started_at: null
completed_at: null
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

- [ ] Două livrări ale aceleiași curse nu dublează costul sau profitul.
- [ ] O lună fără curse are bucket real cu costuri fixe și profit negativ, nu `NO_DATA`.
- [ ] Profitul negativ nu are nicio cale către XP sau profil.
- [ ] Ajustările sunt semnate, explicite și legate de intrarea originală.

## Verificare

- `npm test -- company-finance`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: De completat.

Verificări executate și rezultat: De completat.

Fișiere și documente actualizate: De completat.

Limitări sau follow-up: De completat.

## Definition of Done

- [ ] Criterii îndeplinite și verificate.
- [ ] Dovezi completate și documentație actualizată.
- [ ] Status Done și `completed_at` completat.
- [ ] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
