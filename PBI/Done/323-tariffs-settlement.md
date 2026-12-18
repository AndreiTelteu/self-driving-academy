---
id: "323"
title: "Tarife versionate, quote înghețat și decontare terminală"
status: "Done"
phase: "C"
release: "V1"
priority: "P2"
module: "Economie și companie"
depends_on: ["316", "317", "318", "322"]
owner: "orchestrator"
started_at: "2026-12-18T11:51:08.297Z"
completed_at: "2026-12-18T12:18:50.238Z"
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

- [x] Deturile, așteptarea și schimbarea tarifului nu modifică quote-ul înghețat al cursei.
- [x] `COMPLETED` încasează tariful o singură dată; `FAILED`/`CANCELLED` fără pasager nu inventează revenue.
- [x] O a doua livrare a aceleiași curse este duplicat și nu schimbă soldurile.
- [x] Istoricul decontat nu este rescris de versiuni tarifare noi.

## Verificare

- `npm test -- tariffs`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementate modulele pure deterministe `src/sim/economy-tariff.js` și `src/sim/economy-ledger.js` (PBI 323): programe tarifare SDA versionate (`tariffs-sda-v1` ca date de calibrare provizorii versionate) cu coeficienți întregi în unități minore, rotunjire fixed-point închisă per termen cu BigInt (`HALF_UP`/`HALF_EVEN`/`CEIL`/`FLOOR`), calcul din distanța planificată pe lane ID-uri reale (`plannedRouteDistanceM`) și durata de referință; quote înghețat la acceptare (`ride-quote:<rideId>`, `pricingVersion`, tariff acceptat) care nu se modifică la detururi, așteptare sau versiuni tarifare noi; respingerea civililor înainte de quote (`CIVILIAN_REJECTED`) și fără scriere în ledger; decontare idempotentă pe `rideId` (`ride-settled:<rideId>`) cu `COMPLETED` încasat o singură dată, `FAILED`/`CANCELLED` fără pasager cu venit net zero și refund explicit semnat (`-fare`, `ride-refund:<rideId>`, referință la `settlementId`/`rideId`), `CANCELLED` cu pasager doar taxa de serviciu versionată din quote-ul înghețat, `SCENARIO_RESET` sărit fără înregistrare, duplicate `DUPLICATE` fără modificarea soldurilor, ajustări semnate explicit (`applyAdjustment`), registre FIFO mărginite, totaluri incrementale cu `historyScans: 0`, snapshot/restore verificat și reset explicit de nivel jos; nimic nu folosește ceas de perete, DOM, timere sau aleatorism neînsămânțat.

Verificări executate și rezultat: `npm test -- tariffs` → 19 teste trecute, 0 eșuate, 0 sărite; `npm test` → 830 teste trecute, 0 eșuate pe starea integrată; `node tools/verify.mjs` → All checks passed (10 pack-uri conforme, 99 module parsează/importurile se rezolvă, fără globals implicite, referințele de asset se rezolvă); `npm run docs:map` → `Docs/CODE_MAP.md`: 99 module.

Fișiere și documente actualizate: `src/sim/economy-tariff.js` (nou), `src/sim/economy-ledger.js` (nou), `tests/tariffs.test.mjs` (nou), `Docs/ECONOMY.md` (§2.1, §4, §4.4, §7.1, §12), `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/TAXI.md`, `Docs/PERSISTENCE.md`, `Docs/README.md`, `Docs/CODE_MAP.md` (regenerat).

Limitări sau follow-up: Modulele sunt pure și neconectate încă în `src/main.js`/`runtime`; coeficienții `tariffs-sda-v1` sunt calibrare provizorie versionată, nu rate confirmate de piață; memoria de idempotență este mărginită (8192 chei), deci recunoașterea duplicatelor după evicție este limitată de capacitatea documentată; recenziile, bucket-urile KPI, ledgerul companiei/evoluția și compunerea live/persistența durabilă rămân PBI-uri ulterioare.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-323` (commit `c19e888a`); integrat în main (conflict ROADMAP rezolvat), `finish` → Done.
