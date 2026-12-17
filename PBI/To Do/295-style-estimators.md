---
id: "295"
title: "Estimatori V1 pentru cele 24 de chei de stil"
status: "To Do"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["292", "293", "294"]
owner: null
started_at: null
completed_at: null
---

# 295 Estimatori V1 pentru cele 24 de chei de stil

## Obiectiv

Estimatorii V1 produc candidați explicați pentru toate cele 24 de chei, doar din dovezi suficiente și cu motive de refuz închise.

## Starea actuală și ce lipsește

- Implementează familiile de estimatori pentru viteză/ritm, accelerație/frânare, urmărire, semafoare, STOP/yield și schimbare de bandă.
- Separă headway de minimum gap și refuză identificarea când datele nu acoperă parametrul (`UNIDENTIFIED`, `INSUFFICIENT_EVIDENCE`).
- Păstrează candidații nepublicați și nu modifică profilul în timpul estimării.

## Context și plan

- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 292 — Registru de oportunități, denominatori și ferestre de eligibilitate; trebuie să fie Done înainte de începere.
- 293 — Catalog și registru de parametri (schema 80 chei, V1 24); trebuie să fie Done înainte de începere.
- 294 — Ledger de dovezi, număr efectiv și încredere/contradicții; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Toate cele 24 de chei au cel puțin un estimator valid și fiecare candidat conține valoare, cheie, unitate, dovezi și motiv.
- [ ] O singură observație sau o fereastră incompletă nu produce o valoare stabilă; formulele robuste documentate sunt respectate.
- [ ] Estimatorii nu importă DOM, renderer, ceas sau surse ascunse de adevăr și sunt determiniști.
- [ ] Rezultatele sunt validate împotriva catalogului și pot fi respinse atomic.

## Verificare

- `npm test -- estimators`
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
