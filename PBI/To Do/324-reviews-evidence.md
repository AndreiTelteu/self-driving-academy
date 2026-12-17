---
id: "324"
title: "Recenzii simulate 0–5 din confort, incidente și eșecuri"
status: "To Do"
phase: "C"
release: "V1"
priority: "P2"
module: "Economie și companie"
depends_on: ["299", "310", "317", "318", "322", "323"]
owner: null
started_at: null
completed_at: null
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

- [ ] Ratingul este un întreg 0–5; mediile sunt `ratingSum / reviewCount`, iar lipsa recenziilor este `UNAVAILABLE`.
- [ ] O cursă nu are două recenzii; duplicatul și reissue-ul respectă regulile documentate.
- [ ] Confuziile de confort/incidente nu sunt mascate de un scor unic „bun”.
- [ ] Aceleași fapte și seed produc aceeași recenzie.

## Verificare

- `npm test -- reviews`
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
