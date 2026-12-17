---
id: "308"
title: "Registru de flotă cu identități, clase și configurări deterministe"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["293"]
owner: "orchestrator"
started_at: "2026-12-17T15:24:51.725Z"
completed_at: "2026-12-17T15:36:44.175Z"
---

# 308 Registru de flotă cu identități, clase și configurări deterministe

## Obiectiv

Există un registru pur pentru 24 de taxiuri și 40 de civili (configurabil 20–30 / 20–40, capacitate 70), cu ID-uri stabile și clase deterministe.

## Starea actuală și ce lipsește

- Implementează configurarea validată, limitele, duplicatele, compatibilitatea clasă/tip și generarea deterministă din seed.
- Implementează identitatea stabilă, starea per vehicul și referința la profilul aplicat.
- Expune `list()`, rapoarte și `dispose()` fără a deține physics/mesh-uri.

## Context și plan

- [Docs/FLEET.md](../../Docs/FLEET.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 293 — Catalog și registru de parametri (schema 80 chei, V1 24); trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Configurarea cu limite încălcate, duplicate sau clase incompatibile este refuzată cu motiv.
- [x] Aceeași configurație/seed produce aceleași ID-uri, clase și ordine; `list()` este stabilă.
- [x] Noul vehicul primește ID unic și moștenește versiunea activă a profilului comun.
- [x] Registry-ul nu creează obiecte Three.js și se eliberează complet la `dispose()`.

## Verificare

- `npm test -- fleet-registry`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat registrul pur de flotă în `src/sim/fleet-registry.js` cu configurare validată și înghețată (implicit 24 taxiuri + 40 civili, limite 20–30 / 20–40, capacitate totală 70), refuzuri atomice cu motive închise (`FLEET_REASONS`, `FleetRegistryError`), ID-uri semantice stabile (`createStableId` / `fleetVehicleId`, sloturi pe 4 cifre, max. 256 code units), clase deterministe `sedan`/`compact` din seed și `classPlan` explicit, stare per vehicul înghețată și monotonă (`tick`, `controlMode`, `appliedProfileVersion`), legare la sursa profilului comun (`profileSource.activeProfile()`, moștenirea versiunii active la vehicule noi, refuz `City profile source identity mismatch`), `list()` sortată stabil, `report()` cu matrice fixă 4 rânduri, `addVehicle`/`removeVehicle` fără reutilizare de ID la adăugare normală, `dispose()` idempotent cu eliberarea intrărilor. Modulul nu importă Three.js, DOM, ceas de perete, timere sau `Math.random` și nu deține physics/mesh-uri.

Verificări executate și rezultat: `npm test -- fleet-registry` → 11 teste, 11 trecute, 0 eșuate; `npm test` → 57 teste, 57 trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 35 module, importuri/exporturi, fără globals implicite, referințe asset valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (35 module).

Fișiere și documente actualizate: `src/sim/fleet-registry.js` (nou), `tests/fleet-registry.test.mjs` (nou), `Docs/FLEET.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/TAXI.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Registrul este contract pur, încă neconectat la actorii live, trafic, sănătate, dispatcher, UI sau economie; catalogul mecanic `src/sim/vehicle-classes.js` rămâne planificat (registrul definește doar ID-urile de clasă și tabela explicită de compatibilitate, fără parametri mecanici inventați); integrarea în `src/world/traffic.js` și în compunerea live rămâne pentru PBI-urile dependente.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-308` (commit `dbf8dbe3`); integrat în main (conflict ARCHITECTURE rezolvat păstrând ambele secțiuni), `finish` → Done.
