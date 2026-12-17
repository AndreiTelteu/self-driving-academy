---
id: "337"
title: "Repository IndexedDB: store-uri, rol unic de scriere și tranzacții"
status: "Done"
phase: "E"
release: "V1"
priority: "P2"
module: "Persistență"
depends_on: []
owner: "orchestrator"
started_at: "2026-12-17T15:08:01.422Z"
completed_at: "2026-12-17T15:48:14.739Z"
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

- [x] Doar writer-ul poate scrie; un al doilea tab primește `WRITER_REQUIRED` fără fallback nesigur.
- [x] O tranzacție eșuată nu lasă scrieri parțiale în store-uri.
- [x] Recordurile invalide sau prea mari sunt refuzate cu motiv; nu sunt trunchiate.
- [x] Deschiderea și operațiile sunt testabile cu un adapter fake de storage, fără DOM real în testele pure.

## Verificare

- `npm test -- persistence`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Repository local IndexedDB implementat în `src/core/persistence.js` pentru baza `self-driving-academy` (format `self-driving-academy-local`, schema v2 cu pași expliciți 1 și 2 pentru store-urile documentate și indexurile `byProfile`/`bySession`/`byStatus`/`byGeneration`). Include rol unic de scriere prin Web Locks (`self-driving-academy-persistence-writer`), refuz `READ_ONLY`/`WRITER_HELD_BY_OTHER_TAB`/`WEB_LOCKS_UNAVAILABLE` fără fallback, `wait()` explicit pentru transfer, stări `CLOSED`/`OPENING`/`READY`/`BLOCKED_UPGRADE`/`RELEASED_FOR_UPGRADE`/`FAILED`/`DISPOSED`, validare de record cu limite (depth 24, 20.000 intrări, body 256 KiB, record 1 MiB, listă 512 rânduri) cu coduri și motive închise fără trunchiere, tranzacții multi-store atomice cu injectare deterministă `beforeCommit`/`afterCommit`, mapare `STORAGE_FULL` și export/recuperare migrare cu checksum SHA-256 și row digest. Adaptoare: memorie pur determinist pentru teste și IndexedDB + Web Locks pentru browser.

Verificări executate și rezultat: `npm test -- persistence` → 30 teste, 30 trecute, 0 eșuate, 0 sărite, exit 0; `npm test` → 101 teste, 101 trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 37 module, importuri/exporturi, globals, referințe asset), exit 0; `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (37 module).

Fișiere și documente actualizate: `src/core/persistence.js` (nou), `tests/persistence.test.mjs` (nou), `Docs/PERSISTENCE.md` (status și tabel module), `Docs/CODE_MAP.md` (regenerat).

Limitări sau follow-up: Adaptorul IndexedDB/Web Locks pentru browser este implementat și verificat în teste pure doar pentru căi fail-closed/mapări, fără probe pe IndexedDB real în browser; integrarea în runtime și probele de browser pot fi făcute la PBI-urile ulterioare. Regulile de domeniu pentru profiluri/segmente/checkpoint-uri, autosave, retenție, `.sdasave`, export/import profil și UI rămân pentru PBI 338–344.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-337` (commit `78946894`); integrat în main, `finish` → Done.
