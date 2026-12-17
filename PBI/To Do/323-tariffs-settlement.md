---
id: "323"
title: "Tarife versionate, quote înghețat și decontare terminală"
status: "To Do"
phase: "C"
release: "V1"
priority: "P2"
module: "Economie și companie"
depends_on: ["316", "317", "318", "322"]
owner: null
started_at: null
completed_at: null
---

# 323 Tarife versionate, quote înghețat și decontare terminală

## Obiectiv

Fiecare cursă primește un tarif versionat, o ofertă înghețată la acceptare și exact o decontare la final, cu rambursări și ajustări explicite.

## Starea actuală și ce lipsește

- Implementează programe tarifare versionate, calcul din distanța planificată și durata de referință.
- Implementează decontarea idempotentă pe `rideId`, revenue, refund, service fee și ajustările semnate.
- Respinge civilii înainte de quote și nu decontează închiderile `SCENARIO_RESET` sau duplicatele.

## Context și plan

- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- [Docs/TAXI.md](../../Docs/TAXI.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 317 — Porți fizice de pickup/dropoff cu dovezi de viteză și staționare; trebuie să fie Done înainte de începere.
- 318 — ETA cu interval și progres certificat al rutei; trebuie să fie Done înainte de începere.
- 322 — Ceas economic simulat, zi/lună și epoch-uri; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Deturile, așteptarea și schimbarea tarifului nu modifică quote-ul înghețat al cursei.
- [ ] `COMPLETED` încasează tariful o singură dată; `FAILED`/`CANCELLED` fără pasager nu inventează revenue.
- [ ] O a doua livrare a aceleiași curse este duplicat și nu schimbă soldurile.
- [ ] Istoricul decontat nu este rescris de versiuni tarifare noi.

## Verificare

- `npm test -- tariffs`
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
