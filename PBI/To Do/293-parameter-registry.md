---
id: "293"
title: "Catalog și registru de parametri (schema 80 chei, V1 24)"
status: "To Do"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: []
owner: null
started_at: null
completed_at: null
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

- [ ] Registrul validează toate cele 24 de chei V1 și păstrează compatibilitatea cu schema celor 80 de chei.
- [ ] Fiecare cheie are unitate canonică, domeniu, valoare implicită, stadiu și semantică de dovezi.
- [ ] Constantele fizice Akari R/Kai GT rămân în `src/sim/driver.js` și nu devin parametri de stil.
- [ ] Orice valoare în afara domeniului sau cheie necunoscută este refuzată cu motiv închis.

## Verificare

- `npm test -- parameters`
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
