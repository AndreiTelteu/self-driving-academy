---
id: "334"
title: "Catalogul V1 de provocări: 12 șabloane și evaluatori puri"
status: "To Do"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["328", "329"]
owner: null
started_at: null
completed_at: null
---

# 334 Catalogul V1 de provocări: 12 șabloane și evaluatori puri

## Obiectiv

Există 12 șabloane de provocări în 6 familii, fiecare cu premise, criterii, evaluator pur și validare fail-closed.

## Starea actuală și ce lipsește

- Implementează catalogul celor 12 șabloane și vocabularul de obiective.
- Implementează evaluatori puri pentru fiecare șablon și validarea pragmatică a cataloagelor.
- Asigură fezabilitate în prealabil, zone accesibile și refuzuri numite.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/TAXI.md](../../Docs/TAXI.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Toate cele 12 șabloane validează și au evaluator pur determinist.
- [ ] Un șablon fără capabilitatea necesară sau cu obiectiv imposibil este exclus înainte de ofertă.
- [ ] Evaluatorii nu folosesc HUD, renderer, timp real sau câmpuri inventate.
- [ ] Fiecare șablon are cel puțin un caz pozitiv și unul negativ în teste.

## Verificare

- `npm test -- challenge-catalog`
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
