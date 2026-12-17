---
id: "353"
title: "Decor destructibil și zone de joacă: fizică, stări și evenimente"
status: "To Do"
phase: "F"
release: "V1"
priority: "P2"
module: "Haos și conținut"
depends_on: ["289", "301", "310", "340", "352"]
owner: null
started_at: null
completed_at: null
---

# 353 Decor destructibil și zone de joacă: fizică, stări și evenimente

## Obiectiv

Există șase arhetipuri de decor destructibil în trei zone de joacă, cu impulsuri, stări terminale pe generație, obstacole reale și limite de siguranță.

## Starea actuală și ce lipsește

- Generează zonele skid parking/ramp/demolition alley din datele reale ale hărții, cu obiecte și puncte de intrare.
- Implementează starea `INTACT → MOVED → BROKEN`, impulsurile masă×viteză, reacția vehiculului și obstacolele pentru contextul autonom.
- Implementează `DESTRUCTIBLE_BROKEN` idempotent per obiect/generație, lanțuri și excluderile structurale.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- [Docs/ASSETS.md](../../Docs/ASSETS.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 289 — Event bus validat și scheduler pe tick fix; trebuie să fie Done înainte de începere.
- 301 — Road context autoritativ și index spațial semantic; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 340 — Checkpoint-uri coerente, capture/restore și autosave la tick; trebuie să fie Done înainte de începere.
- 352 — Recuperare, reset lume și restore stil ca operații separate; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Clădirile, drumurile, intersecțiile, liniile STOP și semafoarele nu sunt niciodată destructibile.
- [ ] Același impact produce aceeași stare/eveniment/reacție indiferent de modul MANUAL/LEARNING/AUTO.
- [ ] Obiectele deplasate rămân obstacole reale în context, indiferent de cameră.
- [ ] Limitele de obiecte, coliziuni, fragmente și identități sunt respectate.

## Verificare

- `npm test -- destructible`
- `node tools/verify.mjs`
- probe browser cu impact și reset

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
