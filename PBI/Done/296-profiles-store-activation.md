---
id: "296"
title: "Profiluri imuabile, blend, candidate validation și barieră de activare"
status: "Done"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["293", "294", "295"]
owner: "orchestrator"
started_at: "2026-12-17T18:51:09.806Z"
completed_at: "2026-12-17T19:55:56.703Z"
---

# 296 Profiluri imuabile, blend, candidate validation și barieră de activare

## Obiectiv

Un profil de condus versionat, imutabil și verificabil (checksum) poate fi compus din candidați validați și activat atomic la un tick comun.

## Starea actuală și ce lipsește

- Implementează modelul `DrivingProfile`/delta, istoricul înlănțuit, limita de versiuni și verificarea checksum-ului.
- Implementează formula de blend, validarea atomică a delta-urilor, motivele de refuz și `learningEpoch`/bariera de activare.
- Implementează restaurarea/crearea unui profil nou și resetul de stil ca operații pure, fără a atinge XP sau progres.

## Context și plan

- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 293 — Catalog și registru de parametri (schema 80 chei, V1 24); trebuie să fie Done înainte de începere.
- 294 — Ledger de dovezi, număr efectiv și încredere/contradicții; trebuie să fie Done înainte de începere.
- 295 — Estimatori V1 pentru cele 24 de chei de stil; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] O versiune nouă este creată numai dintr-un delta justificat și validat; fără dovezi nu se creează versiune.
- [x] Profilurile sunt imuabile, istoricul este înlănțuit, iar un checksum sau parent invalid este refuzat.
- [x] Activarea este planificată pentru un singur tick comun și nu teleportează, nu resetează viteza și nu re-evaluează oportunități deja decise.
- [x] Restaurarea/importul nu fabrică valori `LEARNED` și păstrează istoricul chiar dacă migrarea nu este disponibilă.

## Verificare

- `npm test -- profiles`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat modulul pur determinist `src/sim/profiles.js` (PBI 296): versiuni de profil imuabile cu checksum FNV-1a 64-bit verificabil și copii înghețate la citire, istoric înlănțuit cu raportare de goluri și limite (256 total / 128 per profil / 512 intervenții), store în memorie cu idempotență pe segment/intervenție și respingeri atomice, formula de blend cu recență/contradicție/proveniență completă și validarea atomică a delta-urilor față de catalog, controller de activare la un tick comun cu plan validat, rollback și sursă de profil, guard de continuitate + memo bounded de oportunități și barieră în două apeluri pentru restore/import/profil nou/reset de stil, fără apeluri de progresie. Teste deterministe adăugate în `tests/profiles.test.mjs`.

Verificări executate și rezultat: `npm test -- profiles` → 40 teste selectate, 40 trecute, 0 eșuate; `npm test` → 343 teste, 343 trecute, 0 eșuate pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 54 module, importuri/exporturi, globale interzise, referințe asset); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (54 module); `node --check src/sim/profiles.js` / `node --check tests/profiles.test.mjs` → trecute; `git diff --check` → curat.

Fișiere și documente actualizate: `src/sim/profiles.js`, `tests/profiles.test.mjs`, `Docs/CODE_MAP.md`, `Docs/PROFILES.md`, `Docs/LEARNING.md`, `Docs/PARAMETERS.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/TELEMETRY.md`, `Docs/FLEET.md`, `Docs/TAXI.md`.

Limitări sau follow-up: Modul pur de domeniu peste porturi injectate; integrarea live în `src/main.js`/`src/core/runtime.js`, actorii de flotă, UI-ul, persistența și export/import-ul de profil rămân pentru PBI-urile dependente (297, 298, 310, 338, 343, 355 etc.). Smoke test în browser nu a fost necesar deoarece nu s-a modificat wiring-ul runtime/UI.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-296` (commit `10ae8809`); integrat în main (merge curat), `finish` → Done.
