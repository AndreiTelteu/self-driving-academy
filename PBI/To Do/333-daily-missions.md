---
id: "333"
title: "Trei misiuni zilnice, calendar local și recompense idempotente"
status: "To Do"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["328", "329", "330", "331"]
owner: null
started_at: null
completed_at: null
---

# 333 Trei misiuni zilnice, calendar local și recompense idempotente

## Obiectiv

Fiecare zi calendaristică reală generează exact trei misiuni zilnice deterministe, dintre care cel puțin una fără learning, cu expirare și recompense idempotente.

## Starea actuală și ce lipsește

- Implementează generatorul determinist pe `(playerId, date, versions)` cu fus orar fix și suport pentru zile DST de 23/24/25 ore.
- Implementează cele trei misiuni, cel puțin una `MANUAL` și fallback-uri realizabile.
- Implementează expirarea la granița zilei, fără XP offline/backlog și fără re-randare la reload.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.
- 330 — Evaluatori specializați I: confort, urmărire și semafoare/STOP; trebuie să fie Done înainte de începere.
- 331 — Evaluatori specializați II: orașul te copiază, schimbarea obiceiului și provocarea flotei; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Aceeași zi și versiuni produc exact aceleași trei misiuni, fără re-randare la reload sau schimbare de stil.
- [ ] Cel puțin una dintre misiuni este jucabilă în `MANUAL` fără learning.
- [ ] O misiune incompletă expiră la graniță și nu produce XP offline.
- [ ] Rollback-ul de ceas nu deschide o recompensă nouă; recompensele sunt idempotente.

## Verificare

- `npm test -- daily`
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
