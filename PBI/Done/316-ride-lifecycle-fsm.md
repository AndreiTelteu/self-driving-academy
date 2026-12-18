---
id: "316"
title: "Ciclul de viață al cursei: stare, evenimente și snapshot"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["314", "315"]
owner: "orchestrator"
started_at: "2026-12-18T00:06:49.711Z"
completed_at: "2026-12-18T10:59:31.140Z"
---

# 316 Ciclul de viață al cursei: stare, evenimente și snapshot

## Obiectiv

Fiecare cursă urmează un FSM închis de la alocare la terminal, cu evenimente idempotente, tick monoton și snapshot/restore verificat.

## Starea actuală și ce lipsește

- Implementează stările `TO_PICKUP → PICKUP → TO_DROPOFF → DROPOFF → COMPLETED` plus `FAILED`/`CANCELLED` și motivele lor.
- Implementează identitatea stabilă, idempotența pe `eventId`, monotonicitatea tick-ului și deținerea revendicării.
- Implementează `snapshot`/`restore` sigur și limitele de curse/identități.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/FLEET.md](../../Docs/FLEET.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 314 — Program de cereri, validare și coadă mărginită de curse; trebuie să fie Done înainte de începere.
- 315 — Dispatcher de taxiuri cu cost real și revendicări; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Tranzițiile invalide sunt refuzate fără modificarea stării; o cursă terminală nu reînvie.
- [x] Aceeași livrare de eveniment nu produce două tranziții sau două revendicări.
- [x] Snapshot-ul readuce doar curse active cu revendicările reale; snapshot-ul corupt este refuzat.
- [x] O cursă fără revendicare nu poate progresa și nu este pierdută tăcut.

## Verificare

- `npm test -- ride-fsm`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat modulul pur `src/sim/ride-fsm.js` deasupra portului dispatcher-ului PBI 315: FSM închis `TO_PICKUP → PICKUP → TO_DROPOFF → DROPOFF → COMPLETED` plus `FAILED`/`CANCELLED` cu motive închise, identități stabile de cursă/tranziție, idempotență pe `eventId` cu detectarea conflictelor, tick monoton global, verificarea claim-ului exact, eliberare strictă la tranzițiile terminale, snapshot/restore atomic doar pentru curse active cu claim real, limite mărginit cu evacuare FIFO a curselor terminale, `reset`/`dispose` fără eliberare de claim-uri și compatibilitate directă cu portul lifecycle fleet-health. Au fost adăugate 27 de teste deterministe, inclusiv integrare cu dispatcher-ul real și fleet-health.

Verificări executate și rezultat: `npm test -- ride-fsm` → PASS 27/27; `npm test` → PASS 710/710 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 91 module, importuri/exporturi, globals, assets); `npm run docs:map` → PASS (91 module).

Fișiere și documente actualizate: `src/sim/ride-fsm.js`, `tests/ride-fsm.test.mjs`, `Docs/TAXI.md`, `Docs/FLEET.md`, `Docs/DATA_FORMATS.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/README.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modul pur de domeniu, neconectat încă în compoziția live (fără modificări `src/main.js`/runtime); integrarea live, pickup/dropoff gates, ETA, markere pasager și takeover rămân în PBI 317–321. Nu a fost rulat smoke browser, nefiind atins renderer/UI.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; prima încercare de subagent a expirat după scrierea modulului; reluat cu subagent r2 în worktree `pbi-316` (commit `38e44c9b`); integrat în main (merge curat), `finish` → Done.
