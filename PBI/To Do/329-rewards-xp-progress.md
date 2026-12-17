---
id: "329"
title: "Recompense, deblocări, XP fără pierdere și nivelul jucătorului"
status: "To Do"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["289", "290", "328"]
owner: null
started_at: null
completed_at: null
---

# 329 Recompense, deblocări, XP fără pierdere și nivelul jucătorului

## Obiectiv

Progresul jucătorului folosește un ledger XP fracționar idempotent, fără debite, cu niveluri versionate și timp activ creditat numai din fapte reale.

## Starea actuală și ce lipsește

- Implementează `PlayerProgress` cu sold XP fracționar, surse idempotente și niveluri versionate.
- Implementează timpul activ cu excluderi pentru pauză, focus pierdut, AFK, offline, Chaos și replay.
- Implementează recompensele misiunilor, deblocările aditive și refuzul oricărei operații care scade XP sau nivelul.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PRODUCT.md](../../Docs/PRODUCT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 289 — Event bus validat și scheduler pe tick fix; trebuie să fie Done înainte de începere.
- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Soldul XP este exact suma intrărilor; nicio operație nu poate scădea soldul sau nivelul.
- [ ] Aceeași sursă de recompensă nu este creditată de două ori.
- [ ] Pauza, focus pierdut, offline și Chaos nu credită XP; reluarea nu recuperează timpul pierdut.
- [ ] Deblocările nu blochează accesul la taxiurile/mașinile existente.

## Verificare

- `npm test -- progress`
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
