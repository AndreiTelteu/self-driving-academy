---
id: "306"
title: "Priorități explicite, sidecar și politică de yield"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["301", "302", "303", "305"]
owner: null
started_at: null
completed_at: null
---

# 306 Priorități explicite, sidecar și politică de yield

## Obiectiv

Intersecțiile au reguli explicite de prioritate și o politică de yield care acceptă sau refuză spații pe baza profilului și a contextului real.

## Starea actuală și ce lipsește

- Implementează sidecar-ul de priorități derivat din harta reală, conflictele și ordinea de trecere.
- Implementează politica de yield și decizia de acceptare/refuz în funcție de gap și viteză.
- Expune conflictele și motivul deciziei pentru explicații și debug.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 301 — Road context autoritativ și index spațial semantic; trebuie să fie Done înainte de începere.
- 302 — Behavior FSM și recuperarea din blocaj; trebuie să fie Done înainte de începere.
- 303 — Cruise targets, following policy și control longitudinal; trebuie să fie Done înainte de începere.
- 305 — Politici de semafoare și STOP, cu dovezi de oprire; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Conflictele și prioritățile provin din harta reală, nu din presupuneri de titlu sau ordine de array.
- [ ] O manevră de yield acceptată/refuzată este raportată cu motiv închis și fără date inventate.
- [ ] Situațiile de deadlock sau stagnare sunt detectate și raportate pentru recuperare.
- [ ] Rezultatele sunt identice pentru aceleași fapte și seed-uri.

## Verificare

- `npm test -- priority-yield`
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
