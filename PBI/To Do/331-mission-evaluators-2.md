---
id: "331"
title: "Evaluatori specializați II: orașul te copiază, schimbarea obiceiului și provocarea flotei"
status: "To Do"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["296", "297", "299", "310", "328"]
owner: null
started_at: null
completed_at: null
---

# 331 Evaluatori specializați II: orașul te copiază, schimbarea obiceiului și provocarea flotei

## Obiectiv

Misiunile avansate pot evalua propagarea stilului în flotă, schimbarea unui obicei și obiectivele de serviciu ale flotei exclusiv din fapte.

## Starea actuală și ce lipsește

- Implementează evaluatorul de copiere a orașului din activări reale de profil și efecte observate.
- Implementează evaluatorul de schimbare a obiceiului din comparații versionate și episoade repetate.
- Implementează evaluatorul provocării flotei cu buget de incidente și obiective de serviciu.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- [Docs/FLEET.md](../../Docs/FLEET.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 297 — Worker serial, coadă de joburi și bucla live de learning; trebuie să fie Done înainte de începere.
- 299 — Metrici de comportament, confort, serviciu și adaptoare KPI; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Evaluatorii nu declară succes fără activare/observație reală și nu folosesc date din afara simulării.
- [ ] O schimbare de profil sau un reset de epoch invalidează dovezile incompatibile.
- [ ] Obiectivele de flotă acoperă toți actorii relevanți, nu doar cei vizibili.
- [ ] Evaluatorii nu modifică profilul, XP-ul sau flota.

## Verificare

- `npm test -- mission-evaluators-2`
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
