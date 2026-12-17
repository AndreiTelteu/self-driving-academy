---
id: "309"
title: "Sănătatea flotei, fapte închise și reset de scenariu"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["308"]
owner: "orchestrator"
started_at: "2026-12-17T15:40:25.273Z"
completed_at: "2026-12-17T15:57:04.144Z"
---

# 309 Sănătatea flotei, fapte închise și reset de scenariu

## Obiectiv

Disponibilitatea fiecărui vehicul este derivată din fapte externe închise, iar resetul de scenariu eliberează cursele și revendicările o singură dată.

## Starea actuală și ce lipsește

- Implementează stările `AVAILABLE`, `BLOCKED`, `DAMAGED`, `OFFLINE` și faptele externe idempotente.
- Cooperează cu claims/cursele pentru eliberare deterministă și păstrează statistici/profiluri conform politicii.
- Implementează resetul de scenariu fără dubluri și fără teleportare.

## Context și plan

- [Docs/FLEET.md](../../Docs/FLEET.md)
- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 308 — Registru de flotă cu identități, clase și configurări deterministe; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Fiecare fapt produce exact o tranziție și un motiv închis; un fapt necunoscut nu schimbă starea.
- [x] Un taxi blocat/avariat/offline nu poate fi propus de dispatcher și nu păstrează curse active.
- [x] Resetul închide fiecare cursă o dată, eliberează claims-urile și nu creează duplicate la repetare.
- [x] Un taxi dispărut din registry nu poate păstra o cursă alocată.

## Verificare

- `npm test -- fleet-health`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat modulul pur `src/sim/fleet-health.js` (PBI 309) peste porturile explicite registry/dispatcher/lifecycle/demand/ETA: stări închise `AVAILABLE`/`BLOCKED`/`DAMAGED`/`OFFLINE`, tabelul celor șase fapte externe (`TRAFFIC_BLOCK`, `IMMOBILIZATION`, `COLLISION_DAMAGE`, `RECOVERY`, `SERVICE_WITHDRAWN`, `SERVICE_RETURNED`) cu motive închise, memorie idempotentă `factId` (limită 1024) și jurnal de fapte mărginit (256), coordonare deterministă a eliberării revendicărilor/curselor (închiderea cursei active cu `FAILED` și motivul terminal, eliberare directă cu `TAXI_*` pentru revendicări fără cursă), `availableTaxis()` care exclude taxiurile indisponibile/revendicate/conduse de jucător, oracolul de integritate `report().consistent`, reset de scenariu idempotent cu politici `stats`/`profiles` și păstrarea `controlMode`, plus detectarea și curățarea taxiurilor dispărute din registry. Adăugate teste deterministe în `tests/fleet-health.test.mjs` și actualizate documentele aferente și `Docs/CODE_MAP.md`.

Verificări executate și rezultat: `npm test -- fleet-health` → 18 teste, 18 trecute, 0 eșuate; `npm test` → 119 teste, 119 trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 38 module, importuri/exporturi, fără globals implicite, referințe asset valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (38 module).

Fișiere și documente actualizate: `src/sim/fleet-health.js` (nou), `tests/fleet-health.test.mjs` (nou), `Docs/FLEET.md`, `Docs/TAXI.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modulul este contract pur peste porturi injectate; nu este încă conectat în `src/main.js`, actorii live, trafic, producătorii fizici de fapte, dispatcher-ul/cursele/ETA reale sau UI (PBI-urile ulterioare). Catalogul mecanic `vehicle-classes` și integrarea live rămân planificate.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-309` (commit `9265ac97`); integrat în main, `finish` → Done.
