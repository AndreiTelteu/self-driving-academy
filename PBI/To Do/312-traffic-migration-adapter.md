---
id: "312"
title: "Migrarea `traffic.js` la adaptorul instanțiat al flotei"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["310", "311"]
owner: null
started_at: null
completed_at: null
---

# 312 Migrarea `traffic.js` la adaptorul instanțiat al flotei

## Obiectiv

Randarea și fallback-ul traficului existent sunt migrate la adaptorul de actori, fără a dubla simularea și fără a pierde performanța instanțiată.

## Starea actuală și ce lipsește

- Refolosește cele 15 batch-uri instanțiate și LOD-urile existente ca adaptor de randare pentru actorii flotei.
- Separă rivalii de cursă de flotă și păstrează un fallback vizual/performanță opțional.
- Elimină sursele duplicate de adevăr și păstrează `traffic.js` sau înlocuitorul său documentat.

## Context și plan

- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- [Docs/FLEET.md](../../Docs/FLEET.md)
- [Docs/ARCHITECTURE.md](../../Docs/ARCHITECTURE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 311 — Adaptor live pentru regulile de trafic și observația jucătorului; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Actorii autoritativi sunt aceeași sursă pentru randare, HUD și reguli; nu există două simulări concurente.
- [ ] Randarea instanțiată păstrează LOD-urile, culling-ul și bugetul de cadre; calitatea low reduce doar prezentarea.
- [ ] Rivalii de cursă rămân funcționali și nu sunt numărați în flotă.
- [ ] `npm run test:smoke` trece și scena rămâne vizibilă cu un număr realist de actori.

## Verificare

- `npm test -- traffic-adapter`
- `npm run test:smoke`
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
