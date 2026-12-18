---
id: "325"
title: "Bucket-uri KPI pe zi/lună, istoric și proiecții"
status: "Done"
phase: "C"
release: "V1"
priority: "P2"
module: "Economie și companie"
depends_on: ["296", "322", "323", "324"]
owner: "orchestrator"
started_at: "2026-12-18T13:02:08.654Z"
completed_at: "2026-12-18T13:38:01.434Z"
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

- [x] Totalurile și mediile sunt exacte; nu se calculează medie de medii.
- [x] O lună fără date nu este confundată cu o lună cu zero real; o lună cu costuri fixe și zero curse poate fi negativă.
- [x] Citirea KPI nu rescanează istoricul complet și păstrează `historyScans: 0` structural.
- [x] Proiecția nu înlocuiește venitul realizat și afișează motivul când pragurile lipsesc.

## Verificare

- `npm test -- kpi`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Am implementat modulul pur determinist `src/sim/kpi.js` (PBI 325) pentru bucket-uri KPI incrementale zi/lună cheie-uite pe calendarul și epoch-urile `economy-clock` (120 Hz; zi 144.000 tick-uri, lună 4.320.000 tick-uri): venit în unități minore SDA, curse terminale completed/failed/cancelled, `reviewCount`/`ratingSum`/histogramă 0–5, medii exacte `ratingSum / reviewCount` (fără medie de medii), dimensiuni de serviciu din `acceptedTariff` și dovezi review, expunere certificată vs `NOT_CERTIFIED` (split exact pe granițe), markere de activare profil și intervale de control mărginite, ingestie idempotentă pentru settlement/adjustment/cost/review/exposure (`ride-settled:<rideId>`, `adjustment:<id>`, `cost:<id>`, `ride-review:<rideId>`), reissue istoric delta-only pe bucket-ul terminal original, stări `NO_DATA`/null vs zero real și luni cu costuri fixe și profit negativ, proiecție lunară separată de venitul realizat cu praguri 10 curse / 300 s (36.000 tick-uri), motive închise `FEW_RIDES`/`SHORT_EXPOSURE`/`NO_MONTH`, marcaj `PARTIAL`, capacitate FIFO 512 zile/24 luni cu evicție/ștergere explicită și politică `REFUSE` atomică, totaluri cumulative incrementale cu `historyScans: 0` structural, snapshot/restore verificat și atomic, reset/restore/dispose și agregare pură `aggregateBuckets`. Am adăugat 24 de teste deterministe în `tests/kpi.test.mjs` și am actualizat documentația aferentă.

Verificări executate și rezultat: `npm test -- kpi` → PASS (26/26 teste potrivite: 24 teste KPI + 2 teste metrics); `npm test` → PASS (897/897 teste pe starea integrată); `node tools/verify.mjs` → PASS (10 pack-uri, 105 module, importuri/exporturi, fără globals interzise, referințe asset); `npm run docs:map` → PASS (105 module în `Docs/CODE_MAP.md`).

Fișiere și documente actualizate: `src/sim/kpi.js` (nou), `tests/kpi.test.mjs` (nou), `Docs/ECONOMY.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modul pur de domeniu, neconectat încă în `src/main.js` / compoziția live settlement–review; ledgerul companiei (PBI 326), evoluția companiei, persistența checkpoint/savefile și panourile UI KPI/oraș/companie rămân PBI-uri viitoare. `applyCost` oferă doar distincția generică FIXED/VARIABLE/ADJUSTMENT pentru KPI; cataloagele versionate de costuri/categorii rămân în scope-ul PBI 326.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-325` (commit `c95e9f99`); integrat în main (conflicte ROADMAP rezolvate), `finish` → Done.
