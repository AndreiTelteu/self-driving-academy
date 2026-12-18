---
id: "324"
title: "Recenzii simulate 0–5 din confort, incidente și eșecuri"
status: "Done"
phase: "C"
release: "V1"
priority: "P2"
module: "Economie și companie"
depends_on: ["299", "310", "317", "318", "322", "323"]
owner: "orchestrator"
started_at: "2026-12-18T12:19:20.303Z"
completed_at: "2026-12-18T13:01:37.777Z"
---

# 324 Recenzii simulate 0–5 din confort, incidente și eșecuri

## Obiectiv

Fiecare cursă evaluabilă produce cel mult o recenzie simulată 0–5, derivată din fapte reale de întârziere, confort și incidente.

## Starea actuală și ce lipsește

- Implementează formula de rating, seed-ul determinist de preferință, motivele închise și vocabularul de erori.
- Folosește traces reale de confort și incidente, cu excluderi documentate; reissue explicit păstrează istoricul.
- Nu transformă recenzia în pedeapsă XP și nu modifică accidental profilul de condus.

## Context și plan

- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 299 — Metrici de comportament, confort, serviciu și adaptoare KPI; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 317 — Porți fizice de pickup/dropoff cu dovezi de viteză și staționare; trebuie să fie Done înainte de începere.
- 318 — ETA cu interval și progres certificat al rutei; trebuie să fie Done înainte de începere.
- 322 — Ceas economic simulat, zi/lună și epoch-uri; trebuie să fie Done înainte de începere.
- 323 — Tarife versionate, quote înghețat și decontare terminală; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Ratingul este un întreg 0–5; mediile sunt `ratingSum / reviewCount`, iar lipsa recenziilor este `UNAVAILABLE`.
- [x] O cursă nu are două recenzii; duplicatul și reissue-ul respectă regulile documentate.
- [x] Confuziile de confort/incidente nu sunt mascate de un scor unic „bun”.
- [x] Aceleași fapte și seed produc aceeași recenzie.

## Verificare

- `npm test -- reviews`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat modulul pur determinist `src/sim/reviews.js` (PBI 324) pentru recenzii simulate 0–5: model versionat `reviews-v1` cu coeficienți provizorii și rotunjire `HALF_UP`, formulă `clamp(round(5 − delayPenalty − comfortPenalty − incidentPenalty − failurePenalty + preferenceAdjustment), 0, 5)`, seed de preferință determinist FNV-1a 64 din `(rideId, customerId)` și ajustare uniformă versionată, vocabular închis de motive `review-reasons-v1` (inclusiv decizia rezolvată `BLOCKED_ROUTE`), vocabular închis de erori/refuzuri și statusuri. Recenzia consumă exact snapshotul de confort derivat o singură dată prin `deriveComfortIntervals` (păstrând contoarele de excludere și fără recalculare), fapte explicite de incidente și timp blocat, durată planificată vs. reală și outcome terminal închis, cu dimensiuni separate `delay`/`comfort`/`incident` (`collisions`+`blocked`)/`failure`/`preference` astfel încât un scor bun să nu mascheze confuzii de confort sau incidente. O cursă evaluabilă are cel mult o recenzie (`ride-review:<rideId>`); civilii sunt respinși `CIVILIAN_REJECTED`, `SCENARIO_RESET` și cursele fără pasager sunt sărite fără recenzie inventată, duplicatul întoarce `DUPLICATE` fără rescriere, iar `reissueReview` explicit cu `acknowledgeModelChange: true` păstrează istoricul în `history`, incrementează `revision`, aplică doar delta de `ratingSum`/histogramă și păstrează neschimbate settle-urile. Agregatul întoarce `meanRating = ratingSum / reviewCount` sau `UNAVAILABLE`/`NO_REVIEWS`, registre FIFO mărginite (4096 recenzii / 8192 chei), snapshot/restore verificat atomic, reset explicit de nivel jos și efecte secundare structural zero spre XP/profil/demandă (`ratingToDemandFeedback: false`).

Verificări executate și rezultat: `npm test -- reviews` → 18/18 teste trecute; `npm test` → 859/859 teste trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 102 module, importuri/exporturi, fără globals interzise, referințe asset); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (102 module). Nu s-a rulat smoke browser deoarece PBI-ul este modul pur de domeniu fără modificări `src/main.js`/UI/renderer.

Fișiere și documente actualizate: `src/sim/reviews.js` (nou), `tests/reviews.test.mjs` (nou), `Docs/ECONOMY.md` (§2.1, §5.5, §5.7, §11.2, §12 — contract implementat, status Partial, decizie `BLOCKED_ROUTE` rezolvată), `Docs/ARCHITECTURE.md` (listă module implementate + descriere `reviews`), `Docs/ROADMAP.md` (status capabilitate Economy și Phase C), `Docs/CODE_MAP.md` (regenerat).

Limitări sau follow-up: Modul pur de domeniu, neconectat încă în `src/main.js`/compoziția live a curselor; consumul delta-urilor de recenzie în bucket-urile KPI și histograma pe perioade rămâne pentru PBI 325. Coeficienții de calibrare `reviews-v1` sunt valori provizorii versionate, nu calibrare de piață confirmată; orice recalibrare necesită o versiune nouă de model care nu rescrie istoricul.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-324` (commit `8dbc0949`); integrat în main (conflict ROADMAP rezolvat), `finish` → Done.
