---
id: "339"
title: "Stocarea segmentelor și telemetriei cu coadă de scriere mărginită"
status: "Done"
phase: "E"
release: "V1"
priority: "P2"
module: "Persistență"
depends_on: ["291", "292", "296", "337"]
owner: "orchestrator"
started_at: "2026-12-17T19:56:54.895Z"
completed_at: "2026-12-17T20:14:57.450Z"
---

# 339 Stocarea segmentelor și telemetriei cu coadă de scriere mărginită

## Obiectiv

Segmentele și dovezile sunt persistate în chunks/manifest cu digest, coadă de scriere mărginită și fără a bloca tick-ul.

## Starea actuală și ce lipsește

- Implementează manifestul, chunk-urile de evenimente, sigiliul/digestul și compactarea.
- Implementează coada de scriere mărginită și politicile de backpressure/coalescing.
- Leagă dovezile agregate de profiluri separate de telemetria brută.

## Context și plan

- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 291 — Telemetrie pe tick, segmente, filtre de artefacte și normalizare; trebuie să fie Done înainte de începere.
- 292 — Registru de oportunități, denominatori și ferestre de eligibilitate; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 337 — Repository IndexedDB: store-uri, rol unic de scriere și tranzacții; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Un segment închis este scris o singură dată și poate fi verificat prin digest.
- [x] Qued-ul nu crește nemărginit; depășirea limitei este raportată, nu ascunsă.
- [x] Tick-ul de simulare nu așteaptă I/O și nu pierde segmente acceptate.
- [x] Ștergerea/evicția nu atinge profilurile, dovezile agregate sau progresul.

## Verificare

- `npm test -- segment-storage`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat `src/core/segment-storage.js`: scriere în trei pași manifest → chunks de evenimente → seal cu digest FNV-1a 64 peste lista ordonată, citire/verificare care raportează `INCOMPLETE` cu `UNSEALED_WRITE`/`MISSING_CHUNKS`/`ORDER_VIOLATION`/`DIGEST_MISMATCH`/`SOURCE_INCOMPLETE` fără fabricarea evenimentelor, compactor incremental la cadenta de 20 Hz (6 tick-uri la 120 Hz) cu chunk-uri de 4 KiB, maximum 64 chunk-uri / 4 MiB, evenimente discrete/oportunități la tick exact și continuitate pentru rollover, coadă FIFO mărginită cu `STORAGE_FULL` raportat explicit, coalescing/REJECT pe duplicate, `retry`/`abandon` pentru scrieri eșuate, dovezi agregate legate de profiluri/versiuni separate de telemetria brută și ștergere/evicție izolată de profiluri, progres și dovezi agregate.

Verificări executate și rezultat: `npm test -- segment-storage` → 13/13 pass, 0 fail; `npm test` → 374/374 pass, 0 fail pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 59 module, importuri/exporturi, zero globals interzise, referințe asset); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (59 module); `git status --short` → curat după commit.

Fișiere și documente actualizate: `src/core/segment-storage.js`, `tests/segment-storage.test.mjs`, `Docs/PERSISTENCE.md`, `Docs/TELEMETRY.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Serviciul nu este încă integrat în `src/main.js`/bucla live 120 Hz; verificarea IndexedDB s-a făcut prin adaptorul in-memory al repository-ului PBI 337, fără probă real-browser; retenția pe cote/export-before-delete rămâne PBI 341, checkpoint/autosave PBI 340, iar exportul/importul de profile poate consuma helper-ele de aggregate evidence la PBI 343.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-339` (commit `3fb4a348`); integrat în main (merge curat), `finish` → Done.
