---
id: "341"
title: "Retenție, cote pe domenii și ștergere cu export prealabil"
status: "Done"
phase: "E"
release: "V1"
priority: "P2"
module: "Persistență"
depends_on: ["291", "296", "337", "339", "340"]
owner: "orchestrator"
started_at: "2026-12-19T17:56:06.442Z"
completed_at: "2026-12-19T18:17:43.033Z"
---

# 341 Retenție, cote pe domenii și ștergere cu export prealabil

## Obiectiv

Spațiul de stocare este guvernat de cote separate pentru telemetrie și recorder, cu ștergeri sigure și export obligatoriu înainte de delete.

## Starea actuală și ce lipsește

- Implementează inventarul de artefacte, cotele pe domenii, criteriile de evicție și planurile deterministe.
- Protejează profilurile, progresul, checkpoint-ul activ și ledger-urile dedup; implementează `EXPORT_REQUIRED` și `PROTECTED_OVERFLOW`.
- Implementează marcarea clipurilor parțiale după evicție și raportarea lipsurilor.

## Context și plan

- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 291 — Telemetrie pe tick, segmente, filtre de artefacte și normalizare; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 337 — Repository IndexedDB: store-uri, rol unic de scriere și tranzacții; trebuie să fie Done înainte de începere.
- 339 — Stocarea segmentelor și telemetriei cu coadă de scriere mărginită; trebuie să fie Done înainte de începere.
- 340 — Checkpoint-uri coerente, capture/restore și autosave la tick; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Evicția nu atinge niciodată rândurile protejate; overflow-ul protejat este raportat explicit.
- [x] Exportul prealabil este verificat prin digest și un plan stale/unknown este refuzat.
- [x] Evicțiile sunt deterministe și păstrează clipurile parțiale corect declarate.
- [x] Nicio ștergere nu elimină profilul curent, progresul, XP-ul sau dovada de deduplicare.

## Verificare

- `npm test -- retention`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Am implementat modulul pur determinist `src/core/retention.js` pentru două domenii separate cu cote pe bytes (`INTERVENTION_TELEMETRY`: 32 MiB RAM / 16 MiB durabil; `WORLD_RECORDER`: 32 MiB RAM / 128 MiB durabil, tabel versionat de propuneri): cotele lipsă/null/Infinite/NaN/negative/fracționare sau denumite în durate sunt refuzate cu `QUOTA_MISSING`, niciodată tratate drept nelimitate. Inventarul validat de artefacte (domeniu, tip, secvență, bytes RAM/DB, identitate clip, protecție, status) respinge intrările invalide și segmentele/telemetria în domeniul recorder cu coduri închise (`INVENTORY_INVALID`, `DOMAIN_UNKNOWN`). Ștergerea necesită un document de export `self-driving-academy-retention-export` format 1 cu digest SHA-256 peste JSON canonic (reutilizând `canonicalCheckpointJSON`/`checkpointDigest` din `checkpoints.js`): `planCleanup` refuză fără digest (`EXPORT_REQUIRED`), `applyCleanup` recalculează și refuză la inventar schimbat (`EXPORT_MISMATCH`), iar planurile modificate/necunoscute/aplicate de două ori sunt refuzate (`PLAN_UNKNOWN`/`PLAN_STALE`). Criteriile `OLDEST_FIRST` (secvență ascendentă, tie UTF-16 pe ID), `LARGEST_FIRST` (bytes declarați descrescător) și `WHOLE_DOMAIN`, cu `targetBytes`/`maxEvictions`, produc planuri deterministe cu before/after, evicted și retained. Rândurile protejate (`PROFILE`, `PROGRESS`, `ACTIVE_CHECKPOINT`, `DEDUP_LEDGER`, `COMMERCIAL_LEDGER`, `AGGREGATE_EVIDENCE`) și cele `PINNED` consumă cotă dar nu sunt niciodată candidați de evicție; overflow-ul doar pe protejate produce starea `PROTECTED_OVERFLOW` cu zero evicții și `NOTHING_TO_EVICT`, iar `evictArtifacts` direct pe protejate refuză cu `PROTECTED_EVICTION`. Evicția parțială a unui clip sigilat re-declară rândurile păstrate `PARTIAL`/`RETENTION_EVICTED` cu `missingSequences` sortate unic în rezultat, inventarul actualizat și următorul export. Am adăugat 24 de teste deterministe, inclusiv verificare independentă SHA-256, replay determinist și puritate structurală.

Verificări executate și rezultat: `npm test -- retention` → PASS 24/24; `npm test` → PASS 1006/1006 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 116 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (116 module în `Docs/CODE_MAP.md`). PBI-ul nu modifică runtime/UI, deci nu s-au rulat smoke/probe browser.

Fișiere și documente actualizate: `src/core/retention.js`, `tests/retention.test.mjs` (noi); `Docs/PERSISTENCE.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Contract pur, neconectat încă în `src/main.js`, tranzacțiile live IndexedDB, adaptoarele de segmente/checkpoint-uri, programarea retenției sau UI; cotele sunt valori de calibrare propuse. `targetBytes` limitează bytes RAM+DB combinați, iar `WHOLE_DOMAIN` respinge `targetBytes` cu `REQUEST_INVALID`.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-19: Claim → In Progress; implementat și verificat în worktree `pbi-341` (commit `d96636b6`); integrat în main, verificat pe starea integrată, `finish` → Done.
