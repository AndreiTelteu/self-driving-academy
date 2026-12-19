---
id: "355"
title: "Catalogul V2: 56 chei R, migrare V1→V2 și rollback"
status: "Done"
phase: "G"
release: "V2"
priority: "P3"
module: "Extensii V2"
depends_on: ["293", "296", "338", "343"]
owner: "orchestrator"
started_at: "2026-12-19T18:44:06.715Z"
completed_at: "2026-12-19T19:13:44.003Z"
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

- [x] Profilurile V1 existente rămân identice în valori/proveniență după migrare; cheile lipsă sunt marcate explicit.
- [x] O cheie rezervată poate rămâne `RESERVED_UNSET`; nu se inventează valori.
- [x] Cheile necunoscute/unitățile greșite sunt refuzate la migrare și la estimare.
- [x] Migrarea eșuată lasă sursa neatinsă și permite recuperarea.

## Verificare

- `npm test -- v2-catalog`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Am implementat catalogul V2 complet în `src/sim/parameters-v2.js`: `schemaVersion 2`/`catalogVersion 2`, layout 10×8/80 chei cu cele 24 definiții M V1 reutilizate neschimbate plus toate cele 56 chei R documentate cu categorii, unități, domenii/range-uri, valori implicite, descrieri și status de suport din `Docs/PARAMETERS.md`; cheile R rămân `RESERVED`, `implemented: false`, `estimable: false`, `learnable: false`, `evidence: null`, fără estimatori/produse fizice inventate. Am extins `src/core/profile-transfer.js` cu migrarea explicită V1→V2 catalog-2 (`migrateProfileDocumentV1ToV2Catalog`): păstrează fiecare valoare, unitate, provenance, ID/depth/checksum și istoric V1, nu modifică sursa sau rândurile stocate, marchează cheile lipsă explicit ca `DEFAULT`/`CATALOG_DEFAULT` cu `evidence: null` și fără confidence/uncertainty inventate sau le poate lăsa `null`/`RESERVED_UNSET`; rollback-ul V2→V1 restaurează exact documentul/checksum-ul V1 original din `migratedFrom`, iar editările post-migrare ne-reprezentabile sunt refuzate `MIGRATION_NOT_REPRESENTABLE`. Migrarea atomică prin portul de tranzacție (`commitProfileDocumentV1ToV2Migration`/`migrateProfileDocumentV1ToV2Atomic`) scrie zero la eșec, lasă sursa byte-identică și permite retry/recover, cu deduplicare la commit repetat și refuz fără suprascriere la conflict. Cheile necunoscute și unitățile greșite sunt refuzate la migrare, validarea catalogului și estimare (`UNKNOWN_PARAMETER`/`UNIT_MISMATCH`), iar cheile R sunt refuzate la estimare (`NOT_IMPLEMENTED`/`RESERVED`); estimatorii V1 pentru cele 24 chei M rămân neschimbați. Am adăugat 10 teste deterministe.

Verificări executate și rezultat: `npm test -- v2-catalog` → PASS 10/10; `npm test -- profile-transfer` → PASS 10/10 (testele PBI 343 rămân verzi); `npm test` → PASS 1058/1058 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 120 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (120 module în `Docs/CODE_MAP.md`). PBI-ul nu modifică runtime/UI, deci nu s-a rulat smoke/browser probe.

Fișiere și documente actualizate: `src/sim/parameters-v2.js`, `tests/v2-catalog.test.mjs` (noi); `src/core/profile-transfer.js`, `Docs/PARAMETERS.md`, `Docs/PROFILES.md`, `Docs/PERSISTENCE.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Reader-ul/writer-ul runtime de profiluri V2, consumatorii/estimatorii/evidențele pentru cheile R, wiring-ul live UI/export-import și cele 15 provocări extinse V2 rămân planificate. Helper-ul legacy PBI 343 `migrateProfileDocumentV1ToV2` rămâne helper-ul schema-2/catalog-1 pentru compatibilitate; migrarea completă de catalog folosește schema-2/catalog-2. `src/sim/driver.js` și fizica nu sunt modificate.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-19: Claim → In Progress; implementat și verificat în worktree `pbi-355` (commit `d9ca6b95`); integrat în main (conflict PERSISTENCE rezolvat păstrând savefile PBI 342 și profile-transfer PBI 343/355), verificat pe starea integrată, `finish` → Done.
