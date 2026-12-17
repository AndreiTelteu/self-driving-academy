---
id: "345"
title: "Setări persistate, preferințe și remapare taste/acțiuni"
status: "To Do"
phase: "F"
release: "V1"
priority: "P2"
module: "Interfață"
depends_on: ["290", "336", "337"]
owner: null
started_at: null
completed_at: null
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

- [ ] Setările lipsă încarcă valorile implicite cu sursă explicită; resetul schimbă versiunea doar la diferențe reale.
- [ ] O tastă remapată produce aceeași acțiune în modul corespunzător și nu creează conflicte duplicate.
- [ ] Setările supraviețuiesc reload-ului și sunt izolate de profil/progres.
- [ ] Dialogul de setări respectă contractul de accesibilitate și nu adaugă listener-e globale.

## Verificare

- `npm test -- settings`
- `node tools/verify.mjs`
- probe browser remapare + reload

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
