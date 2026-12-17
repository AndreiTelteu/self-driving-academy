---
id: "336"
title: "Fundația de panouri accesibile și dialoguri read-only"
status: "To Do"
phase: "A"
release: "V1"
priority: "P1"
module: "Interfață"
depends_on: []
owner: null
started_at: null
completed_at: null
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

- [ ] Un panou închis nu citește și nu randează; deschis se actualizează la cel mult 10 Hz.
- [ ] Focus-ul intră în dialog, Tab/Shift+Tab rămân în el, Escape îl închide și restaurează focusul.
- [ ] Niciun panou nu adaugă listener pe `window`/`document`; hostul deține comenzile globale.
- [ ] Panourile nu modifică starea jocului direct și expun erori/reason code reale.

## Verificare

- `npm test -- panel-foundation`
- `node tools/verify.mjs`
- probe browser de accesibilitate/focus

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
