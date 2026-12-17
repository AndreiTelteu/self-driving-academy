---
id: "355"
title: "Catalogul V2: 56 chei R, migrare V1→V2 și rollback"
status: "To Do"
phase: "G"
release: "V2"
priority: "P3"
module: "Extensii V2"
depends_on: ["293", "296", "338", "343"]
owner: null
started_at: null
completed_at: null
---

# 355 Catalogul V2: 56 chei R, migrare V1→V2 și rollback

## Obiectiv

Catalogul complet de 80 de chei este disponibil cu migrare explicită V1→V2, valori lipsă marcate `DEFAULT` și rollback V1 posibil.

## Starea actuală și ce lipsește

- Adaugă cele 56 de chei R cu unități, domenii, valori implicite și status de implementare.
- Implementează migrarea V1→V2 păstrând valorile/unitățile/proveniența și marcând cheile lipsă.
- Implementează refuzul editărilor ne-ambalabile în V1 și păstrarea versiunii V1 pentru rollback.

## Context și plan

- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 293 — Catalog și registru de parametri (schema 80 chei, V1 24); trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 338 — Persistența profilului și activării în aceeași tranzacție; trebuie să fie Done înainte de începere.
- 343 — Export/import de profil de condus cu activare explicită; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Profilurile V1 existente rămân identice în valori/proveniență după migrare; cheile lipsă sunt marcate explicit.
- [ ] O cheie rezervată poate rămâne `RESERVED_UNSET`; nu se inventează valori.
- [ ] Cheile necunoscute/unitățile greșite sunt refuzate la migrare și la estimare.
- [ ] Migrarea eșuată lasă sursa neatinsă și permite recuperarea.

## Verificare

- `npm test -- v2-catalog`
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
