---
id: "336"
title: "Fundația de panouri accesibile și dialoguri read-only"
status: "Done"
phase: "A"
release: "V1"
priority: "P1"
module: "Interfață"
depends_on: []
owner: "orchestrator"
started_at: "2026-12-17T15:07:57.321Z"
completed_at: "2026-12-17T15:28:53.359Z"
---

# 336 Fundația de panouri accesibile și dialoguri read-only

## Obiectiv

Există o fundație UI comună pentru panouri/dialoguri native, read-only, cu focus trap, Escape, refresh mărginit și zero listener-e globale.

## Starea actuală și ce lipsește

- Definește primitivele native (`button type=button`, `role=dialog`, `aria-modal`, focus trap, Escape prin portul de pauză, restaurare focus).
- Oferă un contract de refresh open-only (max 10 Hz) și zero citiri/randări când panoul este închis.
- Separă hostul de proiecție: panourile trimit intenții prin porturi, nu dețin starea domeniului.

## Context și plan

- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/FLEET.md](../../Docs/FLEET.md)
- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- [Docs/ARCHITECTURE.md](../../Docs/ARCHITECTURE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- Niciuna.

## Criterii de acceptare

- [x] Un panou închis nu citește și nu randează; deschis se actualizează la cel mult 10 Hz.
- [x] Focus-ul intră în dialog, Tab/Shift+Tab rămân în el, Escape îl închide și restaurează focusul.
- [x] Niciun panou nu adaugă listener pe `window`/`document`; hostul deține comenzile globale.
- [x] Panourile nu modifică starea jocului direct și expun erori/reason code reale.

## Verificare

- `npm test -- panel-foundation`
- `node tools/verify.mjs`
- probe browser de accesibilitate/focus

## Dovezi de finalizare

Rezultat implementare: Fundație comună `src/ui/panels.js` pentru panouri/dialoguri native read-only: primitive `button type=button`, dialog `role=dialog` cu `aria-modal`/`labelledby`/`describedby`, intrare focus, focus trap Tab/Shift+Tab, închidere Escape prin portul de pauză al hostului cu restaurare focus și mod exact de pauză, contract refresh open-only limitat la 10 Hz (12 tick-uri fixe la 120 Hz; închis returnează `SKIPPED_CLOSED` cu zero citiri/randări), proiecții read-only și intenții trimise doar prin porturi către host, cu coduri reale de eroare/refuz. `src/main.js` compune un singur `createPanelHost` cu `pauseFocusPort` și păstrează comportamentul existent pause/photo/atlas.

Verificări executate și rezultat: `npm test -- panel-foundation` → 11/11 pass; `npm test` → 32/32 pass pe starea integrată; `node tools/verify.mjs` → toate verificările au trecut (31 module, importuri/exporturi valide, zero globals interzise); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (31 module); `npm run test:smoke` → passed (overlay ascuns, 11+ frames, interacțiune race/pause/atlas/photo validă, fără erori de consolă); `node tools/probe-panel-foundation.mjs` → passed cu 0 failures în Chrome headless (closed `SKIPPED_CLOSED`/zero reads-renders, dialog ARIA corect, focus pe Close, focus trap Tab/Shift+Tab, refuz intenție `PROBE_REFUSED` afișat, Escape prin port cu restaurare focus/pauză, `globalAdds` window/document = 0).

Fișiere și documente actualizate: `src/ui/panels.js` (nou), `src/main.js`, `src/ui/styles.css`, `tests/panel-foundation.test.mjs` (nou), `tools/probe-panel-foundation.mjs` (nou), `Docs/ARCHITECTURE.md`, `Docs/README.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Niciuna blocantă pentru PBI 336. Nu este montat încă un panou de produs vizibil jucătorului; PBI-urile ulterioare (344–350, 357) vor crea panourile pe hostul unic `sim.panels`, cu read model-uri și porturi de intenții proprii și hotkey-uri în `main.js`.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-336` (commit `87db5c21`); integrat în main, `finish` → Done.
