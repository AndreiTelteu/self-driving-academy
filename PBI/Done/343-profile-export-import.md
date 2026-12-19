---
id: "343"
title: "Export/import de profil de condus cu activare explicită"
status: "Done"
phase: "E"
release: "V1"
priority: "P2"
module: "Persistență"
depends_on: ["296", "297", "337", "338", "341"]
owner: "orchestrator"
started_at: "2026-12-19T18:18:28.747Z"
completed_at: "2026-12-19T18:39:57.533Z"
---

# 343 Export/import de profil de condus cu activare explicită

## Obiectiv

Profilurile pot fi exportate/importate separat de savefile, cu dovezi agregate implicit și activare explicită prin bariera de epoch.

## Starea actuală și ce lipsește

- Implementează documentul de export/import al profilului, dovezile agregate și opțiunea explicită pentru telemetrie brută în limite.
- Validează schema, checksum-ul, proveniența și refuză profilurile străine/stale.
- Implementează importul fără activare implicită și activarea ulterioară explicită.

## Context și plan

- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 297 — Worker serial, coadă de joburi și bucla live de learning; trebuie să fie Done înainte de începere.
- 337 — Repository IndexedDB: store-uri, rol unic de scriere și tranzacții; trebuie să fie Done înainte de începere.
- 338 — Persistența profilului și activării în aceeași tranzacție; trebuie să fie Done înainte de începere.
- 341 — Retenție, cote pe domenii și ștergere cu export prealabil; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Importul nu modifică progresul, setările sau economia și nu activează automat profilul.
- [x] Un profil străin/corupt sau cu dovezi peste limită este refuzat.
- [x] Activarea ulterioară respectă bariera de epoch și nu teleportează vehiculele.
- [x] Exportul implicit conține dovezi agregate, nu telemetrie brută nejustificată.

## Verificare

- `npm test -- profile-transfer`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Am implementat contractul pur determinist de export/import profil în `src/core/profile-transfer.js`: document `self-driving-academy-profile-export` v1 cu checksum SHA-256 peste JSON canonic SDA-CJSON-1 (reutilizând convențiile din `checkpoints.js`), versiuni complete cu provenance/unități/checksums, hărți de chei rezervate, agregate recalculate (numărători, indicatori, dovezi per-cheie) și telemetrie doar ca referințe de segmente implicit (`included:false`, `rawEventCount:0`); telemetria brută este inclusă doar la cerere explicită, cu limită de 512 evenimente (`TELEMETRY_LIMIT_EXCEEDED`), iar calea de repository refuză telemetria brută. Reader-ul strict aplică limite 1 MiB/depth 24, respinge chei duplicate/trailing/inliterale invalide, versiuni mai noi înainte de interpretarea checksum-ului, profiluri străine/player/engine incompatibil, checksum-uri de versiune/document, istoric incomplet, chei rezervate/parametri necunoscuți, unități/range-uri și mismatch-uri de agregate, cu coduri închise și fără a expune valori parțiale. Importul validează complet și scrie toate versiunile reconstruite într-o singură tranzacție `profiles` prin portul injectat (cu rollback la eșec), nu citește/scrie `progress`/`settings`/economie și nu activează niciodată (`activated:false`, `activation:null`); un al doilea import identic este idempotent. Activarea este un pas separat explicit: verifică versiunea existentă în store și potrivirea profile/engine/tick, deschide bariera `learningEpoch` la următoarea graniță de tick, închide segmentul curent cu `PROFILE_CHANGE`, invalidează job-urile din epoch-ul vechi, publică o activare comună pentru flotă și abia după rezolvarea barierei persistă atomic pointer-ul de activare + noul `learningEpoch`; `TICK_NOT_REACHED` rămâne `PENDING` fără scriere, refuzul barierei nu scrie nimic, `ALREADY_ACTIVE` nu deschide o a doua barieră, iar rezultatele târzii din epoch-ul vechi sunt refuzate (`LATE_RESULT`/`STALE_GENERATION`), fără teleportarea vehiculelor. Am inclus și helper-e pure V1→V2 cu păstrarea valorilor/unităților/provenance-ului, marcarea default-urilor și rollback exact (`MIGRATION_NOT_REPRESENTABLE`). Am adăugat 10 teste deterministe.

Verificări executate și rezultat: `npm test -- profile-transfer` → PASS 10/10; `npm test` → PASS 1016/1016 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 117 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (117 module în `Docs/CODE_MAP.md`). PBI-ul nu modifică runtime/UI, deci nu s-a rulat smoke/browser probe.

Fișiere și documente actualizate: `src/core/profile-transfer.js`, `tests/profile-transfer.test.mjs` (noi); `Docs/PERSISTENCE.md`, `Docs/PROFILES.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Modulul este contract pur peste porturi injectate, neconectat încă în `src/main.js` sau UI; helper-ele de migrare V1→V2 sunt doar documente pure (catalog/reader/writer V2 și migrarea rândurilor V1 stocate rămân planificate); activarea se bazează pe host pentru rehidratarea store-ului în memorie al barierei cu versiunile imutabile importate (testele verifică potrivirea checksum-urilor între store-ul durabil și barieră).

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-19: Claim → In Progress; implementat și verificat în worktree `pbi-343` (commit `e4d4461a`); integrat în main, verificat pe starea integrată, `finish` → Done.
