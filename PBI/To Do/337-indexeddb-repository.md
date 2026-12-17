---
id: "337"
title: "Repository IndexedDB: store-uri, rol unic de scriere și tranzacții"
status: "To Do"
phase: "E"
release: "V1"
priority: "P2"
module: "Persistență"
depends_on: []
owner: null
started_at: null
completed_at: null
---

# 337 Repository IndexedDB: store-uri, rol unic de scriere și tranzacții

## Obiectiv

Există un repository local IndexedDB cu schema versionată, rol unic de scriere și tranzacții multi-store validate.

## Starea actuală și ce lipsește

- Implementează baza `self-driving-academy`, store-urile documentate și deschiderea/migrarea explicită a schemei.
- Implementează Web Locks/single-writer și refuzul scrierilor din tab-urile non-writer.
- Implementează validare de record, limite de mărime, tranzacții atomice și erori închise.

## Context și plan

- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- [Docs/ARCHITECTURE.md](../../Docs/ARCHITECTURE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- Niciuna.

## Criterii de acceptare

- [ ] Doar writer-ul poate scrie; un al doilea tab primește `WRITER_REQUIRED` fără fallback nesigur.
- [ ] O tranzacție eșuată nu lasă scrieri parțiale în store-uri.
- [ ] Recordurile invalide sau prea mari sunt refuzate cu motiv; nu sunt trunchiate.
- [ ] Deschiderea și operațiile sunt testabile cu un adapter fake de storage, fără DOM real în testele pure.

## Verificare

- `npm test -- persistence`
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
