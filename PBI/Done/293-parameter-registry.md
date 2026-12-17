---
id: "293"
title: "Catalog și registru de parametri (schema 80 chei, V1 24)"
status: "Done"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: []
owner: "orchestrator"
started_at: "2026-12-17T15:07:49.045Z"
completed_at: "2026-12-17T15:24:23.702Z"
---

# 293 Catalog și registru de parametri (schema 80 chei, V1 24)

## Obiectiv

Există un registru versionat al parametrilor de stil, cu unități, domenii, valori implicite, roluri și plafoane tehnice, separat de constantele fizice ale bazei.

## Starea actuală și ce lipsește

- Implementează catalogul V1 cu cele 24 de chei M și schema pregătită pentru cele 80 de chei totale.
- Mapează constantele fizice reale din `src/sim/driver.js` fără a le amesteca cu parametrii de stil învățați.
- Definește validarea catalogului, cheile rezervate, plafoanele de siguranță și refuzul valorilor necunoscute sau nefinite.

## Context și plan

- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- Niciuna.

## Criterii de acceptare

- [x] Registrul validează toate cele 24 de chei V1 și păstrează compatibilitatea cu schema celor 80 de chei.
- [x] Fiecare cheie are unitate canonică, domeniu, valoare implicită, stadiu și semantică de dovezi.
- [x] Constantele fizice Akari R/Kai GT rămân în `src/sim/driver.js` și nu devin parametri de stil.
- [x] Orice valoare în afara domeniului sau cheie necunoscută este refuzată cu motiv închis.

## Verificare

- `npm test -- parameters`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Registru versionat de parametri de stil în `src/sim/parameters.js`: schemă 80 chei (10 categorii × 8 sloturi; 24 chei M V1 + 56 chei R rezervate), catalog V1 complet pentru cele 24 de chei M cu unitate canonică, domeniu inclusiv, valoare implicită, rol, stadiu și semantică de dovezi (context, canal, episoade minime, prag de durată/expoziție convertit la 120 Hz, tokeni de cerințe). Statusurile implemented/estimable sunt derivate din capability registry (toate false/UNSUPPORTED în baza actuală), plafoanele de siguranță documentate sunt metadate înghețate (PLANNED_POLICY), iar validarea catalogului și valorilor folosește motive închise (`KEY_UNKNOWN`, `KEY_EXTENSION_STAGE`, `UNIT_MISMATCH`, `VALUE_NOT_FINITE`, `VALUE_OUT_OF_RANGE`, `DUPLICATE_KEY`, `ENTRIES_EMPTY`, `ENTRY_INVALID`). Constantele fizice Akari R/Kai GT rămân în `src/sim/driver.js` și sunt referențiate read-only prin `BASE_VEHICLE_PHYSICS`, fără a deveni parametri de stil.

Verificări executate și rezultat: `npm test -- parameters` → 13/13 trecute; `npm test` → 21/21 trecute; `node tools/verify.mjs` → toate verificările trecute (pack-uri, 30 module, importuri/exporturi, globale interzise, referințe asset); `Docs/CODE_MAP.md` regenerat cu `npm run docs:map`. Re-verificat pe starea integrată în main: `npm test -- parameters` 13/13 verde, `node tools/verify.mjs` verde.

Fișiere și documente actualizate: `src/sim/parameters.js` (nou), `src/sim/driver.js` (export read-only `BASE_VEHICLE_PHYSICS`, constantele rămân în driver.js), `tests/parameters.test.mjs` (nou), `Docs/PARAMETERS.md`, `Docs/LEARNING.md`, `Docs/ARCHITECTURE.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Cele 56 de chei R rămân sloturi rezervate fără unitate/domeniu/implicit/dovezi conform planului (PBI 355); estimatori, profiluri și consumatorul de politică sunt PBIs ulterioare; plafoanele de siguranță sunt doar metadate Planned policy și nu modifică domeniile catalogului sau fizica bazei.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-293` (commit `e2f19fc0`); integrat în main, `finish` → Done.
