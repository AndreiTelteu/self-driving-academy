---
id: "338"
title: "Persistența profilului și activării în aceeași tranzacție"
status: "To Do"
phase: "E"
release: "V1"
priority: "P2"
module: "Persistență"
depends_on: ["296", "337"]
owner: null
started_at: null
completed_at: null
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

- [ ] Un crash înainte de commit nu lasă nici profil nici activare; după commit ambele există.
- [ ] Citirea verifică checksum-ul și lanțul de versiuni și raportează golurile fără a le umple.
- [ ] Activațiile duplicate și epoch-urile stale sunt refuzate.
- [ ] Importul nu șterge istoricul existent fără operația explicită de înlocuire.

## Verificare

- `npm test -- profile-persistence`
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
