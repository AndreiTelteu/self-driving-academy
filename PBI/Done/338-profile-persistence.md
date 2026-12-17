---
id: "338"
title: "Persistența profilului și activării în aceeași tranzacție"
status: "Done"
phase: "E"
release: "V1"
priority: "P2"
module: "Persistență"
depends_on: ["296", "337"]
owner: "orchestrator"
started_at: "2026-12-17T19:56:48.480Z"
completed_at: "2026-12-17T20:28:02.130Z"
---

# 338 Persistența profilului și activării în aceeași tranzacție

## Obiectiv

Profilurile imuabile, versiunile și activările lor sunt persistate atomic și validate la citire.

## Starea actuală și ce lipsește

- Persistă profilurile, versiunile, activările și epoch-urile în store-urile dedicate.
- Scrie profilul și activarea într-o singură tranzacție, cu verificare de checksum și integritate.
- Refuză profilele/activările corupte sau cu bază lipsă la restore și păstrează istoricul.

## Context și plan

- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 337 — Repository IndexedDB: store-uri, rol unic de scriere și tranzacții; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Un crash înainte de commit nu lasă nici profil nici activare; după commit ambele există.
- [x] Citirea verifică checksum-ul și lanțul de versiuni și raportează golurile fără a le umple.
- [x] Activațiile duplicate și epoch-urile stale sunt refuzate.
- [x] Importul nu șterge istoricul existent fără operația explicită de înlocuire.

## Verificare

- `npm test -- profile-persistence`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat serviciul determinist `src/core/profile-store.js` (PBI 338) peste store-urile dedicate `profiles` și `profileActivations`: rânduri imuabile de versiuni cu checksum verificat, rânduri de activare cu `activeVersionId`, `learningEpoch`, `sequence`, `tick`, identitate jucător/sesiune, origine și checksum FNV-1a 64-bit; commit atomic versiune+activare într-o singură tranzacție cu validare de recorduri și injectare deterministă `beforeCommit`/`afterCommit`; reguli de secvență și epoch monotone cu refuz pentru activări duplicate, revizii stale, epoch-uri stale și tick-uri stale; citire cu verificare checksum și lanț de părinți care raportează golurile fără a le umple; `restoreProfile` fail-closed pentru profiluri/activări corupte sau bază lipsă, fără a șterge istoricul; import aditiv (`importProfileVersions`) fără activare și fără ștergere, plus operația explicită separată `replaceProfileHistory` limitată la profilul țintă. Teste deterministe adăugate în `tests/profile-persistence.test.mjs`.

Verificări executate și rezultat: `npm test -- profile-persistence` → 20 teste, 20 trecute, 0 eșuate; `npm test` → 404 teste, 404 trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 61 module, importuri/exporturi, fără globale interzise, referințe asset); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (61 module); `git diff --check` → curat; `git status --short` → curat după commit.

Fișiere și documente actualizate: `src/core/profile-store.js` (nou), `tests/profile-persistence.test.mjs` (nou), `Docs/PERSISTENCE.md`, `Docs/PROFILES.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Serviciul este expus doar ca fabrică peste portul repository-ului și nu este încă cablat în `src/main.js`/runtime (fără modificări de runtime/UI, deci fără probe browser). Documentele de export/import profil (PBI 343), formatul `.sdasave` (PBI 342), checkpoint/autosave (PBI 340), izolarea sesiunilor (PBI 351) și migrarea catalogului V2 (PBI 355) rămân pentru PBI-urile dependente.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-338` (commit `7496a574`); integrat în main (conflicte docs combinate), `finish` → Done.
