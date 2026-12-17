---
id: "327"
title: "Evoluția companiei: nivel, achiziții, upgrade-uri și refuzuri"
status: "To Do"
phase: "C"
release: "V1"
priority: "P2"
module: "Economie și companie"
depends_on: ["308", "310", "312", "325", "326"]
owner: null
started_at: null
completed_at: null
---

# 327 Evoluția companiei: nivel, achiziții, upgrade-uri și refuzuri

## Obiectiv

Compania poate crește nivelul, poate cumpăra taxiuri reale în același registry și poate aplica upgrade-uri versionate de cost, cu refuzuri atomice.

## Starea actuală și ce lipsește

- Implementează pragurile de nivel bazate pe profit reinvestit, ofertele, achizițiile și upgrade-urile.
- O achiziție acceptată scade cash-ul și adaugă un taxi real cu actor/rută, respectând capacitatea de 30 taxiuri.
- Refuză explicit cash insuficient, nivel insuficient, deținere duplicată sau capacitate depășită fără a muta flota/ledgerul.

## Context și plan

- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- [Docs/FLEET.md](../../Docs/FLEET.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 308 — Registru de flotă cu identități, clase și configurări deterministe; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 312 — Migrarea `traffic.js` la adaptorul instanțiat al flotei; trebuie să fie Done înainte de începere.
- 325 — Bucket-uri KPI pe zi/lună, istoric și proiecții; trebuie să fie Done înainte de începere.
- 326 — Ledger companie: costuri, profit, cash și P&L; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Ofertele și upgrade-urile nu inventează valori și nu modifică profile/fizica/tarifele.
- [ ] Un upgrade se aplică doar din luna simulată următoare și nu rescrie luni anterioare.
- [ ] Achiziția creează un actor real, nu doar o intrare în registry.
- [ ] Refuzurile lasă cash-ul, flota și ledgerul identice.

## Verificare

- `npm test -- company-evolution`
- `node tools/verify.mjs`
- probe browser pentru achiziție/upgrade după UI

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
