---
id: "294"
title: "Ledger de dovezi, număr efectiv și încredere/contradicții"
status: "To Do"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["292", "293"]
owner: null
started_at: null
completed_at: null
---

# 294 Ledger de dovezi, număr efectiv și încredere/contradicții

## Obiectiv

Dovezile pe fiecare parametru sunt agregate determinist, cu număr efectiv de observații, calitate, incertitudine și contradicții explicite.

## Starea actuală și ce lipsește

- Implementează ledgerul de dovezi per cheie din oportunități și episoade, fără duplicate și fără cadre ca unitate.
- Implementează numărul efectiv de eșantioane, stările `UNOBSERVED`/`WEAK`/`ZERO`/`OBSERVED`, calitatea și contradicțiile.
- Expune pragurile de suficiență pentru estimatori fără a publica sau activa profiluri.

## Context și plan

- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 292 — Registru de oportunități, denominatori și ferestre de eligibilitate; trebuie să fie Done înainte de începere.
- 293 — Catalog și registru de parametri (schema 80 chei, V1 24); trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Numărul efectiv de observații nu este numărul de cadre și tratează corect aparițiile corelate.
- [ ] `ZERO` observat cu dovezi suficiente rămâne distinct de `UNOBSERVED`; contradicțiile severe nu sunt medii ascunse.
- [ ] Aceleași oportunități și seed-uri produc aceleași dovezi și aceeași stare de încredere.
- [ ] Ledgerul nu creează job-uri, profiluri sau versiuni și respectă limitele de memorie.

## Verificare

- `npm test -- evidence`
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
