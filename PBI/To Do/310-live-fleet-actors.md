---
id: "310"
title: "Actori live de flotă, politică comună și selecție/preluare"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["290", "296", "300", "302", "303", "304", "305", "306", "307", "308", "309"]
owner: null
started_at: null
completed_at: null
---

# 310 Actori live de flotă, politică comună și selecție/preluare

## Obiectiv

Flota devine populație autoritativă de actori (taxiuri și civili) cu proprietate unică, pași fizici la 120 Hz, politică comună și preluare din orice vehicul.

## Starea actuală și ce lipsește

- Implementează actorii live cu stare autoritativă, rută, bandă, autoritate de control, profil aplicat și ciclu de viață spawn/remove.
- Leagă profilul activ la toți actorii, inclusiv cei din afara camerei și cei viitori, cu alegeri probabilistice seed-uite.
- Implementează selecția, preluarea în MANUAL/LEARNING și revenirea în AUTO fără teleportare, cu un singur scaun PLAYER.

## Context și plan

- [Docs/FLEET.md](../../Docs/FLEET.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 300 — Lane graph direcționat și route planner A*; trebuie să fie Done înainte de începere.
- 302 — Behavior FSM și recuperarea din blocaj; trebuie să fie Done înainte de începere.
- 303 — Cruise targets, following policy și control longitudinal; trebuie să fie Done înainte de începere.
- 304 — Control lateral și politică de schimbare a benzii; trebuie să fie Done înainte de începere.
- 305 — Politici de semafoare și STOP, cu dovezi de oprire; trebuie să fie Done înainte de începere.
- 306 — Priorități explicite, sidecar și politică de yield; trebuie să fie Done înainte de începere.
- 307 — Explicații de decizie, cache-uri și fixture-uri de scenarii autonomie; trebuie să fie Done înainte de începere.
- 308 — Registru de flotă cu identități, clase și configurări deterministe; trebuie să fie Done înainte de începere.
- 309 — Sănătatea flotei, fapte închise și reset de scenariu; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Populația reală respectă limitele și fiecare actor are o singură sursă de adevăr, independentă de cameră.
- [ ] Aceeași versiune de profil ajunge la toți taxii/civilii la tick-ul comun; schimbările afectează doar deciziile viitoare.
- [ ] Preluarea suspendă ruta reală, păstrează pasagerul și cursa, iar revenirea reconciliază poziția fără teleport.
- [ ] Actorii nu pot fi conduși simultan de două autorități; `dispose()` readuce ownership-ul la zero.

## Verificare

- `npm test -- fleet-actors`
- `node tools/verify.mjs`
- probe browser cu 24 taxiuri + 40 civili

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
