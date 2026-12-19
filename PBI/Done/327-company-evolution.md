---
id: "327"
title: "Evoluția companiei: nivel, achiziții, upgrade-uri și refuzuri"
status: "Done"
phase: "C"
release: "V1"
priority: "P2"
module: "Economie și companie"
depends_on: ["308", "310", "312", "325", "326"]
owner: "orchestrator"
started_at: "2026-12-18T14:13:02.641Z"
completed_at: "2026-12-19T16:54:07.571Z"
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

- [x] Ofertele și upgrade-urile nu inventează valori și nu modifică profile/fizica/tarifele.
- [x] Un upgrade se aplică doar din luna simulată următoare și nu rescrie luni anterioare.
- [x] Achiziția creează un actor real, nu doar o intrare în registry.
- [x] Refuzurile lasă cash-ul, flota și ledgerul identice.

## Verificare

- `npm test -- company-evolution`
- `node tools/verify.mjs`
- probe browser pentru achiziție/upgrade după UI

## Dovezi de finalizare

Rezultat implementare: Am implementat fundația pură de evoluție a companiei în `src/sim/company-evolution.js`: nivel de companie din praguri versionate `company-levels-v1` (0/5k/15k/35k/70k/120k SDA) calculate exclusiv din `min(investmentMinorUnits, profitHighWaterMinorUnits)` monoton (profitul singur nu ridică nivelul, pierderile nu îl coboară, fără cale către XP/profil); șase oferte unice `company-vehicle-offers-v1` cu clase reale `sedan`/`compact`, cinci upgrade-uri `company-cost-upgrades-v1` cu efect declarat 5.000–10.000 bp rezolvat la capul real de 50% (5.000 bp), `CompanyCostModifierEntry` versionat pending până la începutul lunii simulate următoare și aplicat doar liniilor de cost noi prin schedule derivat, fără rescrierea lunilor/entrelor istorice și fără modificări de profile/fizică/tarife/KPI. Achiziția acceptată cheltuie cash ca investiție în ledgerul companiei, adaugă taxiul în același registry păstrând slotul și cere un actor real cu rută de bandă prin porturile injectate (`createFleetRegistryEvolutionPort`/`createFleetActorsEvolutionPort`/`createCompanyEvolutionComposition`), respectând capacitatea de 30 taxiuri; duplicatele sunt `ALREADY_OWNED`, iar refuzurile din vocabularul închis (`INSUFFICIENT_CASH`, `LEVEL_REQUIRED`, `ALREADY_OWNED`, `FLEET_UNAVAILABLE`, `FLEET_CAPACITY`, `FLEET_REFUSED`, `LEDGER_REJECTED`, `INVALID_OFFER`, `INVALID_INPUT`) lasă cash-ul, flota, ledgerul, jurnalul și actorii identici. Snapshot/restore verifică ledgerul companiei restaurat, cash/nivel/slot/ruta actorului și respinge atomic snapshot-uri inconsistente; contoarele structurale rămân zero pentru XP/profil/economic/revenue-ledger, iar valoarea flotei folosește doar baza explicită `initialFleetAcquisitionBasisMinorUnits` sau raportează `UNAVAILABLE/INITIAL_FLEET_ACQUISITION_BASIS_OPEN`. Am adăugat 17 teste deterministe.

Verificări executate și rezultat: `npm test -- company-evolution` → PASS 17/17; `npm test` → PASS 948/948 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 111 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (111 module în `Docs/CODE_MAP.md`). PBI-ul nu modifică runtime/UI, deci nu s-a rulat smoke/browser probe; verificarea browser pentru achiziție/upgrade rămâne după panoul companiei.

Fișiere și documente actualizate: `src/sim/company-evolution.js` (nou), `tests/company-evolution.test.mjs` (nou), `Docs/ECONOMY.md`, `Docs/FLEET.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Fundație pură, neconectată încă în `src/main.js`, panoul companiei sau persistența durabilă; proba browser de achiziție/upgrade rămâne după UI. Aplicarea modifier-elor derivate necesită sincronizare la granița de lună prin `advanceTo`/`sync` (sau wrapper-ele `recordRideCost`/`applyFixedCosts`). Cataloagele, costurile, nivelurile și efectele declarate sunt calibrare versionată provizorie, nu date confirmate de piață. `reset()` este resetul low-level al evoluției; ledgerul companiei și registry-ul de flotă injectate rămân în proprietatea apelantului.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-327` (commit `ce5a5f9c`); integrat în main pe 2026-12-19 (conflicte ECONOMY/ROADMAP rezolvate păstrând PBI 326/348/321), verificat pe starea integrată, `finish` → Done.
