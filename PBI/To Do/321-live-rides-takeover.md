---
id: "321"
title: "Compunerea curselor live, preluare/manual și continuitate"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["290", "291", "296", "310", "315", "316", "317", "318", "319", "320"]
owner: null
started_at: null
completed_at: null
---

# 321 Compunerea curselor live, preluare/manual și continuitate

## Obiectiv

Flota reală execută cereri, curse, pickup/dropoff, ETA și pasageri în bucla live, iar jucătorul poate prelua sau reveni păstrând aceeași cursă.

## Starea actuală și ce lipsește

- Combină demand, dispatcher, FSM, gates, ETA, pasager și autopilot într-o singură buclă live la 120 Hz.
- Implementează preluarea taxiului, manual trip-ul, revenirea în AUTO și continuitatea revendicării/zonei/rutei.
- Conectează segmentele MANUAL/LEARNING la telemetrie și păstrează cursa și pasagerul la schimbările de mod.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/FLEET.md](../../Docs/FLEET.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 291 — Telemetrie pe tick, segmente, filtre de artefacte și normalizare; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 315 — Dispatcher de taxiuri cu cost real și revendicări; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 317 — Porți fizice de pickup/dropoff cu dovezi de viteză și staționare; trebuie să fie Done înainte de începere.
- 318 — ETA cu interval și progres certificat al rutei; trebuie să fie Done înainte de începere.
- 319 — Fazele pasagerului, ocupare și markere în lume; trebuie să fie Done înainte de începere.
- 320 — Autopilot taxi: urmărire rută, ancore și staționare; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] O cursă completă poate fi servită în AUTO, MANUAL sau LEARNING cu aceleași reguli fizice.
- [ ] Preluarea păstrează `rideId`, `requestId`, `assignmentId`, zonele, pasagerul și revendicarea.
- [ ] Recuperarea cu pasager termină cursa o singură dată cu motivul documentat și revenue zero.
- [ ] Resetul de scenariu nu lasă curse/claim-uri/acțiuni orfane și nu inventează venit.

## Verificare

- `npm test -- live-rides`
- `npm run test:smoke`
- probe browser pickup→dropoff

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
