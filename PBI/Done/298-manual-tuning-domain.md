---
id: "298"
title: "Versiuni MANUAL_TUNING pentru sliderele de stil"
status: "Done"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["290", "296"]
owner: "orchestrator"
started_at: "2026-12-17T19:56:29.437Z"
completed_at: "2026-12-17T20:19:16.578Z"
---

# 298 Versiuni MANUAL_TUNING pentru sliderele de stil

## Obiectiv

Sliderele pot crea versiuni de profil cu proveniență `MANUAL_TUNING`, fără dovezi sau observații fabricate și fără a declanșa learning.

## Starea actuală și ce lipsește

- Leagă un draft de `baseVersionId`, validează delta-ul și invalidează epoch-ul deschis la aplicare.
- Refuză anularea fără diferențe, valorile invalide și aplicarea peste o bază stale.
- Nu acordă XP, nu completează misiuni și nu scrie în ledgerul de dovezi.

## Context și plan

- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] O aplicare validă creează o versiune versionată cu proveniență `MANUAL_TUNING` și fără intrări de observații.
- [x] Cancel sau delta zero nu creează versiune; o bază schimbată între timp este refuzată explicit.
- [x] Segmentele deschise sunt închise/invalidate conform contractului de epoch.
- [x] Nicio operație de slider nu modifică XP, misiunile sau dovezile de learning.

## Verificare

- `npm test -- manual-tuning`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat domeniul pur determinist `MANUAL_TUNING` în `src/sim/manual-tuning.js` (PBI 298): drafturi imuabile legate de `baseVersionId`/checksum, validare atomică a delta-ului prin poarta catalogului partajat și creare de versiuni imuabile cu proveniență `MANUAL_TUNING`, fără observații/dovezi fabricate; refuzuri explicite pentru cancel fără diferențe, delta zero, valori/chei invalide și bază stale; invalidarea epochului și închiderea segmentului deschis prin bariera partajată în două apeluri (`PENDING` la tick+1, `resolvePending` comite rotirea epochului, închiderea `PROFILE_CHANGE`, anularea joburilor vechi și publicarea activării); zero efecte pe XP, misiuni și ledgerul de dovezi.

Verificări executate și rezultat: `npm test -- manual-tuning` → 10/10 teste trecute; `npm test` → 384/384 teste trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 60 module, fără globale interzise, referințe asset valide); `npm run docs:map` → 60 module regenerate; `git diff --check` → curat.

Fișiere și documente actualizate: `src/sim/manual-tuning.js` (nou), `tests/manual-tuning.test.mjs` (nou), `Docs/PROFILES.md`, `Docs/LEARNING.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modul pur de domeniu peste porturile partajate store/barieră; UI-ul sliderelor (PBI 346), compunerea live în `src/main.js`/bucla de learning și persistența rămân planificate. Aplicarea folosește bariera existentă în două apeluri: `applyDraft` întoarce `PENDING` la `tick+1`, iar `resolvePending` comite invalidarea epochului la următoarea graniță de tick.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-298` (commit `eb1c13a9`); integrat în main (conflict ROADMAP rezolvat păstrând ambele secțiuni), `finish` → Done.
