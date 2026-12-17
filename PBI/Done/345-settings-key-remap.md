---
id: "345"
title: "Setări persistate, preferințe și remapare taste/acțiuni"
status: "Done"
phase: "F"
release: "V1"
priority: "P2"
module: "Interfață"
depends_on: ["290", "336", "337"]
owner: "orchestrator"
started_at: "2026-12-17T16:15:08.028Z"
completed_at: "2026-12-17T16:47:45.020Z"
---

# 345 Setări persistate, preferințe și remapare taste/acțiuni

## Obiectiv

Preferințele jucătorului și mapările de taste/acțiuni sunt persistate versionat și aplicate consecvent tuturor modurilor și camerelor.

## Starea actuală și ce lipsește

- Implementează modelul de setări/control preferences cu versiune monotonă și valori implicite documentate.
- Implementează remaparea acțiunilor noi fără a fura tastele existente (`M`, `L`, `G`, etc.) și fără conflicte.
- Expune UI-ul de setări și salvează doar la schimbare reală.

## Context și plan

- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.
- 337 — Repository IndexedDB: store-uri, rol unic de scriere și tranzacții; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Setările lipsă încarcă valorile implicite cu sursă explicită; resetul schimbă versiunea doar la diferențe reale.
- [x] O tastă remapată produce aceeași acțiune în modul corespunzător și nu creează conflicte duplicate.
- [x] Setările supraviețuiesc reload-ului și sunt izolate de profil/progres.
- [x] Dialogul de setări respectă contractul de accesibilitate și nu adaugă listener-e globale.

## Verificare

- `npm test -- settings`
- `node tools/verify.mjs`
- probe browser remapare + reload

## Dovezi de finalizare

Rezultat implementare: Implementat modelul versionat de setări și `ControlPreferences` în `src/core/settings.js` cu valori implicite documentate, sursă explicită (`DEFAULTS`, `REPOSITORY`, `DEFAULTS_INVALID`, `DEFAULTS_UNAVAILABLE`), versiune monotonă care se schimbă doar la diferențe reale și validare strictă. Remaparea acțiunilor de mod (`TAKE_MANUAL`, `REQUEST_LEARNING`, `RETURN_TO_AUTO`, `LEAVE_LEARNING`) refolosește validatorul PBI 290, păstrează tastele bazei (`M`, `L`, `G`, taste de condus/meniu, `O`) rezervate și refuză duplicatele/modificatorii/codurile invalide fără a muta versiunea sau a scrie. Serviciul persistă doar schimbările reale în store-ul `settings` (cheie `playerId`) al repository-ului IndexedDB, izolat de profile/progress; fără IndexedDB sau Web Locks aplică doar în memorie și raportează onest `SETTINGS_APPLIED_NOT_SAVED`. `src/ui/settings-panel.js` expune dialogul nativ accesibil pe host-ul `panels.js` (`O` și rândul din meniul Pit Lane), cu focus trap/Escape/restaurare focus și zero listener-e globale; `src/main.js` oglindește remapările în `modes`, aplică preferințele în `params` și trimite tastele remapate către `modes.submitIntent`.

Verificări executate și rezultat: `npm test -- settings` → 8/8 pass, 0 fail; `npm test` → 209/209 pass pe starea integrată; `node tools/verify.mjs` → toate verificările au trecut (10 pack-uri, 49 module, importuri/exporturi, zero globals interzise, referințe asset valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (49 module); `npm run test:smoke` → passed (WebGPU, primul frame, overlay ascuns, interacțiune race/pause/atlas/photo validă, fără erori de consolă); `node tools/probe-panel-foundation.mjs` → passed, `failures: []`; `node tools/probe-settings.mjs` → passed, `failures: []` (defaults `DEFAULTS`, dialog accesibil cu `O`, focus trap/Escape/focus restaurat pe canvas-ul vizibil, zero listener-e globale, remapare `TAKE_MANUAL -> K` salvată `COMMITTED` v2, refuz `M` rezervat și `U` duplicat fără scriere, preferințe cameră/mute aplicate, tasta `K` produce `MANUAL`, vechea `E` ignorată, reload păstrează `REPOSITORY` v4 + preferințele + remaparea și `K` produce `MANUAL`).

Fișiere și documente actualizate: `src/core/settings.js` (nou), `src/ui/settings-panel.js` (nou), `src/main.js`, `src/sim/modes.js`, `src/ui/hud.js`, `src/ui/styles.css`, `tests/settings.test.mjs` (nou), `tests/modes.test.mjs`, `tools/probe-settings.mjs` (nou), `README.md`, `Docs/README.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/PERSISTENCE.md`, `Docs/FLEET.md`, `Docs/LEARNING.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Persistența reală necesită IndexedDB și rolul writer Web Locks; fără ele schimbările rămân doar în memorie și sunt raportate ca `SETTINGS_APPLIED_NOT_SAVED` (fără fallback localStorage). Preferința `units` acceptă în V1 doar `metric` (SI), fără conversie imperială. Slider-ele de stil, pipeline-ul live de learning, panourile de flotă/KPI și eticheta HUD de mod rămân PBI-uri ulterioare.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-345` (commit `7f31feac`); integrat în main (conflicte ARCHITECTURE/ROADMAP combinate), `finish` → Done.
