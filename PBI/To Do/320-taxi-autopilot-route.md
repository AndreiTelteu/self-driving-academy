---
id: "320"
title: "Autopilot taxi: urmărire rută, ancore și staționare"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["303", "304", "305", "306", "313", "316", "317"]
owner: null
started_at: null
completed_at: null
---

# 320 Autopilot taxi: urmărire rută, ancore și staționare

## Obiectiv

Un taxi autonom urmează ruta asignată, se apropie de ancoră, oprește și staționează pentru pickup/dropoff folosind aceeași stivă de autonomie.

## Starea actuală și ce lipsește

- Conectează route planner-ul, contextul rutier și controller-ele la execuția unei curse taxi.
- Implementează oprirea la ancoră, dwell-ul și reluarea după pickup/dropoff.
- Tratează rerutarea, blocajul și recuperarea fără a inventa pași fizici.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 303 — Cruise targets, following policy și control longitudinal; trebuie să fie Done înainte de începere.
- 304 — Control lateral și politică de schimbare a benzii; trebuie să fie Done înainte de începere.
- 305 — Politici de semafoare și STOP, cu dovezi de oprire; trebuie să fie Done înainte de începere.
- 306 — Priorități explicite, sidecar și politică de yield; trebuie să fie Done înainte de începere.
- 313 — Zone de serviciu și ancore de rute taxi; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 317 — Porți fizice de pickup/dropoff cu dovezi de viteză și staționare; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Taxiul ajunge în zona reală și finalizează etapa numai după regula de viteză/dwell.
- [ ] Ruta urmată respectă semnale/STOP/priorități/yield ca orice actor autonom.
- [ ] O rută blocată declanșează recuperarea/rerutarea documentată fără teleport.
- [ ] Autopilotul demo/race existent rămâne separat și nu este declarat înlocuitor pentru acest stack.

## Verificare

- `npm test -- taxi-autopilot`
- probe browser cu cursă completă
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
