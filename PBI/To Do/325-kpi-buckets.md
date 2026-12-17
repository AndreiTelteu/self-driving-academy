---
id: "325"
title: "Bucket-uri KPI pe zi/lună, istoric și proiecții"
status: "To Do"
phase: "C"
release: "V1"
priority: "P2"
module: "Economie și companie"
depends_on: ["296", "322", "323", "324"]
owner: null
started_at: null
completed_at: null
---

# 325 Bucket-uri KPI pe zi/lună, istoric și proiecții

## Obiectiv

Există read model-uri KPI incrementale pentru venit, curse, review-uri și histogramă, cu proiecții corecte și fără scanarea istoricului.

## Starea actuală și ce lipsește

- Implementează bucket-urile de zi/lună cu revenue, curse terminale, reviewCount, ratingSum, histogramă și exposure.
- Implementează proiecția lunară cu pragurile documentate și stările `INSUFFICIENT_DATA`.
- Păstrează capacitatea de istoric, ștergerea/evicția și costul de citire mărginit.

## Context și plan

- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 322 — Ceas economic simulat, zi/lună și epoch-uri; trebuie să fie Done înainte de începere.
- 323 — Tarife versionate, quote înghețat și decontare terminală; trebuie să fie Done înainte de începere.
- 324 — Recenzii simulate 0–5 din confort, incidente și eșecuri; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Totalurile și mediile sunt exacte; nu se calculează medie de medii.
- [ ] O lună fără date nu este confundată cu o lună cu zero real; o lună cu costuri fixe și zero curse poate fi negativă.
- [ ] Citirea KPI nu rescanează istoricul complet și păstrează `historyScans: 0` structural.
- [ ] Proiecția nu înlocuiește venitul realizat și afișează motivul când pragurile lipsesc.

## Verificare

- `npm test -- kpi`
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
