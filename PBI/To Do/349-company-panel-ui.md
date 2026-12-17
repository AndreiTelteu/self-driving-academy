---
id: "349"
title: "Panoul companiei: profit, costuri, cash, flotă și investiții"
status: "To Do"
phase: "C"
release: "V1"
priority: "P2"
module: "Interfață"
depends_on: ["326", "327", "336"]
owner: null
started_at: null
completed_at: null
---

# 349 Panoul companiei: profit, costuri, cash, flotă și investiții

## Obiectiv

Panoul Companie expune indicatorii, lunile, costurile, ofertele și upgrade-urile reale, cu confirmare și refuzuri explicite.

## Starea actuală și ce lipsește

- Implementează panoul read-only peste ledgerul companiei și evoluția acesteia.
- Afișează profitul negativ explicit, lunile fără date, costurile pe categorii și starea fiecărei investiții.
- Trimite achizițiile/upgrade-urile prin portul de evoluție și confirmă explicit înainte de acțiune.

## Context și plan

- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 326 — Ledger companie: costuri, profit, cash și P&L; trebuie să fie Done înainte de începere.
- 327 — Evoluția companiei: nivel, achiziții, upgrade-uri și refuzuri; trebuie să fie Done înainte de începere.
- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Acțiunile dezactivate explică motivul (cash/nivel/deținere) și nu inventează oferte.
- [ ] Refuzurile sunt afișate cu codul real și nu schimbă ledgerul/flota.
- [ ] Panoul respectă accesibilitatea și nu scrie XP/profil/tarife.
- [ ] Vizualizarea este exactă pentru luni reale și nu mediază medii.

## Verificare

- `npm test -- company-ui`
- `node tools/verify.mjs`
- probe browser achiziție/upgrade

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
